'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// `create-memda service` asks the
// RUNNING CTM's restart gate and waits for it to allow BEFORE it stops anything, so a service switch
// cannot cut a live session's gate mid-run.
//
// Drives lib/service-gate.js directly with injected fetch/sleep/clock -- no server, no port.
// Drives `create-memda service` end to end: a REAL loopback HTTP gate on an ephemeral port, and
// a recorded (never real) service manager. Nothing here runs systemctl/launchctl or touches a default
// port: every gate the CLI reads is one this file started, and every service command is a plan string
// the fake `run` records.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const nodeChild = require('node:child_process');
const { waitForServiceGate, DEFAULT_WAIT_MS } = require('../lib/service-gate');
const { main, HELP } = require('../bin/create-memda');
const SU = require('../lib/service-unit');
const { CURRENT } = require('../lib/brand');
const { writeFakeServiceManager } = require('../lib/cutover/fake-service-manager');
const { fakeDeps, tmpDir } = require('./helpers');
const { projectDirs } = require('../../../tools/lib-repo-layout.js');

// --- The wait loop, with no network and no real clock --------------------------------------

// A fetch stub over a fixed list of answers (`{ status, json }`, or an Error to throw). Past the end
// it repeats the last answer, so a "grows clear" test writes its own sequence.
function stubFetch(answers) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return {
      status: answer.status || 200,
      json: async () => {
        if (answer.raw !== undefined) throw new SyntaxError('not json');
        return answer.json;
      },
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

// A fake clock: `now()` reads it, `sleep(ms)` advances it and records the ms.
function fakeClock() {
  let t = 0;
  const sleeps = [];
  return { sleeps, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } };
}

const BLOCKED = { status: 409, json: { ok: false, gate: 'blocked', active_sessions: 2, blocking_sessions: [{ id: 'a', label: 'session A' }, { id: 'b', label: 'session B' }] } };
const CLEAR = { status: 200, json: { ok: true, gate: 'clear' } };

function collectLogs() {
  const lines = [];
  return { lines, log: (line) => lines.push(line) };
}

test('default wait is two hours', () => {
  assert.equal(DEFAULT_WAIT_MS, 2 * 60 * 60 * 1000);
});

test('a gate blocked twice then clear proceeds as `allowed` after two polls', async () => {
  const clock = fakeClock();
  const fetchImpl = stubFetch([BLOCKED, BLOCKED, CLEAR]);
  const { lines, log } = collectLogs();
  const out = await waitForServiceGate({ port: 45678, fetchImpl, sleep: clock.sleep, now: clock.now, log });
  assert.deepEqual(out, { proceed: true, reason: 'allowed', blockers: [] });
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(clock.sleeps.length, 2);
  // One progress line per CHANGED blocker set: the same two sessions, one line, not two.
  assert.equal(lines.filter((l) => l.startsWith('Waiting for')).length, 1);
  assert.match(lines[0], /Waiting for 2 session\(s\) to go idle before switching the service: session A, session B$/);
  for (const call of fetchImpl.calls) assert.equal(call.url, 'http://127.0.0.1:45678/api/instance/update-gate');
});

test('ECONNREFUSED is `no_ctm` and never sleeps', async () => {
  const clock = fakeClock();
  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' }) });
  const fetchImpl = stubFetch([refused]);
  const out = await waitForServiceGate({ port: 45678, fetchImpl, sleep: clock.sleep, now: clock.now, log: () => {} });
  assert.deepEqual(out, { proceed: true, reason: 'no_ctm', blockers: [] });
  assert.equal(clock.sleeps.length, 0);
  assert.equal(fetchImpl.calls.length, 1);
});

test('a network-guard refusal to dial a primary port is `no_ctm` too', async () => {
  // packages/shared/network/external-network-guard.js refuses a TEST process the primary port before a
  // socket opens, with this code -- `packages/ctm/lib/dial-outcome.js` PRE_WIRE_CODES lists it beside
  // ECONNREFUSED. No byte reached a handler, so there is no CTM here to gate on. THIS is the shape an
  // existing installer test (service-unit-memda-app.test.js, a real `service` run with no --port) hits.
  const clock = fakeClock();
  const guarded = Object.assign(new Error('Refused connection to 127.0.0.1:3456 from test context'), { code: 'CTM_PRIMARY_PORT_FROM_TEST' });
  const fetchImpl = stubFetch([guarded]);
  const out = await waitForServiceGate({ port: 3456, fetchImpl, sleep: clock.sleep, now: clock.now, log: () => {} });
  assert.deepEqual(out, { proceed: true, reason: 'no_ctm', blockers: [] });
  assert.equal(clock.sleeps.length, 0);
});

test('an unrelated transport fault is never mistaken for `no_ctm` (fail closed)', async () => {
  const clock = fakeClock();
  const { lines, log } = collectLogs();
  const timedOut = Object.assign(new Error('The operation was aborted'), { code: 'ETIMEDOUT' });
  const out = await waitForServiceGate({ port: 1, fetchImpl: stubFetch([timedOut]), sleep: clock.sleep, now: clock.now, waitMs: 0, log });
  assert.equal(out.proceed, false);
  assert.equal(out.reason, 'deadline');
  assert.equal(lines.filter((l) => l.startsWith('cannot read the CTM restart gate')).length, 1);
});

test('--no-wait on a blocked gate refuses without stopping and never sleeps', async () => {
  const clock = fakeClock();
  const fetchImpl = stubFetch([BLOCKED]);
  const out = await waitForServiceGate({ port: 1, fetchImpl, sleep: clock.sleep, now: clock.now, mode: 'no_wait', log: () => {} });
  assert.deepEqual(out, { proceed: false, reason: 'no_wait', blockers: ['session A', 'session B'] });
  assert.equal(clock.sleeps.length, 0);
  assert.equal(fetchImpl.calls.length, 1);
});

test('the wait deadline refuses and never proceeds, without forcing', async () => {
  const clock = fakeClock();
  const fetchImpl = stubFetch([BLOCKED]);
  const out = await waitForServiceGate({ port: 1, fetchImpl, sleep: clock.sleep, now: clock.now, waitMs: 30000, pollMs: 15000, log: () => {} });
  assert.equal(out.proceed, false);
  assert.equal(out.reason, 'deadline');
  assert.deepEqual(out.blockers, ['session A', 'session B']);
  // 0 -> 15000 -> 30000 (>= deadline): two sleeps, no `force=true` ever sent.
  assert.deepEqual(clock.sleeps, [15000, 15000]);
  for (const call of fetchImpl.calls) assert.equal(call.opts.method, 'GET');
});

test('--restart-anyway proceeds over blockers and names each one', async () => {
  const clock = fakeClock();
  const fetchImpl = stubFetch([BLOCKED]);
  const { lines, log } = collectLogs();
  const out = await waitForServiceGate({ port: 1, fetchImpl, sleep: clock.sleep, now: clock.now, mode: 'restart_anyway', log });
  assert.deepEqual(out, { proceed: true, reason: 'restart_anyway', blockers: ['session A', 'session B'] });
  assert.equal(clock.sleeps.length, 0);
  assert.match(lines.join('\n'), /--restart-anyway: switching the service over 2 blocker\(s\): session A, session B/);
});

test('a 5xx or an unparsable body is blocked, never `clear` (fail closed)', async () => {
  const err = collectLogs();
  const clock = fakeClock();
  // A blocked gate with no countable sessions still counts as one and falls back to the gate reason.
  const reasonOnly = { status: 409, json: { ok: false, gate: 'blocked', reason: 'a backup is running' } };
  const outReason = await waitForServiceGate({ port: 1, fetchImpl: stubFetch([reasonOnly]), sleep: clock.sleep, now: clock.now, mode: 'no_wait', log: err.log });
  assert.deepEqual(outReason, { proceed: false, reason: 'no_wait', blockers: ['a backup is running'] });

  // HTTP 500 in wait mode with a zero budget: one poll, then deadline, proceed:false, error logged once.
  const server = await waitForServiceGate({ port: 1, fetchImpl: stubFetch([{ status: 500, json: {} }]), sleep: clock.sleep, now: clock.now, waitMs: 0, log: err.log });
  assert.equal(server.proceed, false);
  assert.equal(server.reason, 'deadline');
  // A 200 whose body is not JSON is also refused, not treated as clear.
  const garbage = await waitForServiceGate({ port: 1, fetchImpl: stubFetch([{ status: 200, raw: '<html>oops' }]), sleep: clock.sleep, now: clock.now, mode: 'no_wait', log: err.log });
  assert.equal(garbage.proceed, false);
  assert.equal(err.lines.filter((l) => l.startsWith('cannot read the CTM restart gate')).length, 2);
});

test('no listener wins over a mode that would otherwise refuse (a first install proceeds)', async () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  const out = await waitForServiceGate({ port: 1, fetchImpl: stubFetch([refused]), sleep: async () => {}, now: () => 0, mode: 'no_wait', log: () => {} });
  assert.deepEqual(out, { proceed: true, reason: 'no_ctm', blockers: [] });
});

// --- The CLI end to end, against a real loopback gate and a recorded service manager ------

// A real HTTP gate on an ephemeral loopback port. `handler` returns `{ status, json, body }`. The
// returned `port` is the ONLY port the CLI is told about (`--port <port>`), never a default/env one.
async function startGate(t, handler) {
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/instance/update-gate') { res.statusCode = 404; res.end('no'); return; }
    const out = handler() || {};
    res.statusCode = out.status || 200;
    res.setHeader('content-type', out.contentType || 'application/json');
    res.end(out.body !== undefined ? out.body : JSON.stringify(out.json || {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

// A port nothing listens on: bind, read the port, release it. The CLI's fetch then sees ECONNREFUSED.
async function deadPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function checkout(home) {
  const root = path.join(home, 'checkout');
  // The kit resolves the CTM server entry at one of SU.ENTRY_CANDIDATES under the CTM project dir.
  const ctmDir = path.join(root, projectDirs().ctm);
  fs.mkdirSync(path.dirname(path.join(ctmDir, SU.ENTRY_CANDIDATES[0])), { recursive: true });
  fs.writeFileSync(path.join(ctmDir, 'server.js'), '// server\n');
  fs.writeFileSync(path.join(ctmDir, SU.ENTRY_CANDIDATES[0]), '// service entry\n');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'node-bin.sh'), `#!/bin/sh\necho ${process.execPath}\n`);
  return root;
}

function cli(t, extra = {}) {
  const base = tmpDir(t);
  // httpGet answers the health probe main's darwin reinstall now runs after a start; the linux
  // plan has no such wait, so it is inert there. `platform` may be overridden per test.
  const f = fakeDeps({ home: base, cwd: base, httpGet: async () => 200, ...extra });
  // Keep fakeDeps' recorder, but answer the kit's node-bin.sh lookup (`bash <checkout>/bin/node-bin.sh`)
  // with the real node so a non-dry run resolves a runtime without a network or a node install.
  const inner = f.deps.run;
  f.deps.run = (cmd, args, opts) => {
    if (cmd === 'bash') return { status: 0, stdout: `${process.execPath}\n` };
    // main's darwin reinstall (lib/launchd-job-control.js) polls `launchctl print` until the job
    // is gone. Model a job that is NOT loaded, so the settle loop finishes on its first poll and the
    // converging start skips its own bootout; `bootout`/`bootstrap` succeed.
    if (cmd === 'launchctl' && args[0] === 'print') return { status: 113, stdout: '', stderr: `Could not find service "${args[1]}"` };
    return inner(cmd, args, opts);
  };
  return { base, checkout: checkout(base), ...f };
}

// Every service-manager call the run made, as `<file> <args...>` strings.
const serviceCalls = (calls) => calls.run.filter((line) => line[0] === 'launchctl' || line[0] === 'systemctl').map((line) => line.join(' '));

// The STOP and START commands of a switch, on either platform: launchd `bootout`/`bootstrap`, or the
// systemd `disable`/`enable` pair. Drops launchd's read-only `print` polls and systemd's
// `daemon-reload`, so a test asserts the switch itself, not its plumbing.
const stopStartCalls = (calls) => calls.run.filter((line) =>
  (line[0] === 'launchctl' && (line[1] === 'bootout' || line[1] === 'bootstrap'))
  || (line[0] === 'systemctl' && (line.includes('disable') || line.includes('enable'))));

// The gate-before-stop contract is platform-independent, so the install-path tests run on both: darwin
// stops the launchd job (main's reinstall) and linux the systemd unit. The stop/start spellings
// differ per platform (the assertions below).
const PLATFORMS = ['darwin', 'linux'];
const STOP_RE = { darwin: /^launchctl bootout /, linux: /^systemctl --user disable / };
const START_RE = { darwin: /^launchctl bootstrap /, linux: /^systemctl --user enable / };

test('a blocked gate with --no-wait exits 75 and issues NO service command (both platforms)', async (t) => {
  // The gate is asked BEFORE the platform branch, so a refusal runs neither launchd's bootout nor
  // systemd's disable -- the gate-before-stop contract. `serviceCalls` is every launchctl/
  // systemctl call; it must be empty on the darwin path and the linux path alike.
  for (const platform of PLATFORMS) {
    const c = cli(t, { platform });
    const port = await startGate(t, () => BLOCKED);
    const code = await main(['service', '--checkout', c.checkout, '--home', c.base, '--port', String(port), '--no-wait'], c.deps);
    assert.equal(code, 75, platform);
    assert.deepEqual(serviceCalls(c.calls), [], `${platform}: a refused switch ran no service command`);
    const text = c.calls.logs.join('\n');
    assert.match(text, /^Service not switched: 2 session\(s\) still working \(session A, session B\)\. Re-run with --wait-idle <minutes> or --restart-anyway\.$/m, platform);
  }
});

// The sandbox rehearsal path: a home that is NOT this process' HOME plus a `.cutover-sandbox` marker
// makes the kit reach the service manager through the GENERATED fake (lib/cutover/fake-service-manager),
// which records every call and never touches a real systemctl/launchctl. The checkout's service entry
// is a comment-only stub, so a `bootstrap` spawns `node <stub>`, which exits immediately.
function sandboxCli(t) {
  const sandbox = tmpDir(t);
  const home = path.join(sandbox, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.cutover-sandbox'), '');
  const root = path.join(sandbox, 'root');
  fs.mkdirSync(root, { recursive: true });
  const fake = writeFakeServiceManager({
    dir: path.join(sandbox, 'fakebin'), root, home,
    systemdUserDir: path.join(sandbox, 'systemd'), agentsDir: path.join(sandbox, 'agents'),
  });
  const f = fakeDeps({ home: path.join(sandbox, 'real-home'), cwd: sandbox, env: { CUTOVER_FAKE_SERVICE_BIN: fake.dir }, httpGet: async () => 200 });
  // Run the real generated wrapper (its own call log is the evidence), never a real service manager.
  f.deps.run = (file, args, opts = {}) => {
    const r = nodeChild.spawnSync(file, args, { encoding: 'utf8', ...opts });
    return { status: r.status === null ? 127 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  const callsFile = path.join(root, 'service-calls.jsonl');
  const logged = () => (fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { home, checkout: checkout(sandbox), logged, ...f };
}

test('through the generated fake service manager, --no-wait logs nothing and an allowed gate logs the bootout', async (t) => {
  const blocked = sandboxCli(t);
  const blockedPort = await startGate(t, () => BLOCKED);
  assert.equal(await main(['service', '--checkout', blocked.checkout, '--home', blocked.home, '--port', String(blockedPort), '--no-wait'], blocked.deps), 75);
  assert.deepEqual(blocked.logged(), [], 'the fake service manager recorded no call at all');

  const allowed = sandboxCli(t);
  const allowedPort = await startGate(t, () => CLEAR);
  assert.equal(await main(['service', '--checkout', allowed.checkout, '--home', allowed.home, '--port', String(allowedPort)], allowed.deps), 0);
  // The darwin reinstall polls `launchctl print` around the switch (settle + converging
  // start), so the fake records those read-only probes too. Keep the SWITCH itself: exactly one bootout
  // and one bootstrap, in that order.
  const calls = allowed.logged().filter((call) => call.argv[0] === 'bootout' || call.argv[0] === 'bootstrap');
  assert.equal(calls.length, 2, JSON.stringify(allowed.logged()));
  assert.deepEqual(calls[0].argv.slice(0, 2), ['bootout', `gui/${process.getuid()}/${CURRENT.serviceLabel}`]);
  assert.deepEqual(calls[1].argv.slice(0, 2), ['bootstrap', `gui/${process.getuid()}`]);
});

test('--uninstall over a blocked gate with --no-wait also exits 75 and issues NO stop/disable/bootout', async (t) => {
  for (const platform of PLATFORMS) {
    const c = cli(t, { platform });
    const okPort = await startGate(t, () => CLEAR);
    assert.equal(await main(['service', '--checkout', c.checkout, '--home', c.base, '--port', String(okPort)], c.deps), 0, platform);
    const afterInstall = stopStartCalls(c.calls).length;
    assert.equal(afterInstall, 2, `${platform}: the install stopped and started once`);
    const blockedPort = await startGate(t, () => BLOCKED);
    const code = await main(['service', '--checkout', c.checkout, '--home', c.base, '--port', String(blockedPort), '--uninstall', '--no-wait'], c.deps);
    assert.equal(code, 75, platform);
    assert.equal(stopStartCalls(c.calls).length, afterInstall, `${platform}: the refused uninstall added no stop/disable/bootout call`);
    assert.match(c.calls.logs.join('\n'), /Service not switched: 2 session\(s\) still working \(session A, session B\)/, platform);
  }
});

test('--restart-anyway over a blocked gate records the stop and start', async (t) => {
  for (const platform of PLATFORMS) {
    const c = cli(t, { platform });
    const port = await startGate(t, () => BLOCKED);
    const code = await main(['service', '--checkout', c.checkout, '--home', c.base, '--port', String(port), '--restart-anyway'], c.deps);
    assert.equal(code, 0, platform);
    const calls = stopStartCalls(c.calls).map((line) => line.join(' '));
    assert.equal(calls.length, 2, `${platform}: ${calls.join(' | ')}`);
    assert.match(calls[0], STOP_RE[platform], platform);
    assert.match(calls[1], START_RE[platform], platform);
    assert.match(c.calls.logs.join('\n'), /--restart-anyway: switching the service over 2 blocker\(s\): session A, session B/, platform);
  }
});

test('an allowed gate records the stop and start', async (t) => {
  for (const platform of PLATFORMS) {
    const c = cli(t, { platform });
    const port = await startGate(t, () => CLEAR);
    const code = await main(['service', '--checkout', c.checkout, '--home', c.base, '--port', String(port)], c.deps);
    assert.equal(code, 0, platform);
    const calls = stopStartCalls(c.calls).map((line) => line.join(' '));
    assert.equal(calls.length, 2, `${platform}: ${calls.join(' | ')}`);
    assert.match(calls[0], STOP_RE[platform], platform);
    assert.match(calls[1], START_RE[platform], platform);
  }
});

test('no listener on the port records the stop (a first install proceeds)', async (t) => {
  for (const platform of PLATFORMS) {
    const c = cli(t, { platform });
    const port = await deadPort();
    const code = await main(['service', '--checkout', c.checkout, '--home', c.base, '--port', String(port)], c.deps);
    assert.equal(code, 0, platform);
    const calls = stopStartCalls(c.calls).map((line) => line.join(' '));
    assert.equal(calls.length, 2, `${platform}: ${calls.join(' | ')}`);
    assert.match(calls[0], STOP_RE[platform], platform);
    assert.match(calls[1], START_RE[platform], platform);
  }
});

test('a dry run never reads the gate (it stops nothing)', async (t) => {
  for (const platform of PLATFORMS) {
    const c = cli(t, { platform });
    // A gate that would refuse loudly if it were ever reached.
    const port = await startGate(t, () => { throw new Error('the gate must not be read on a dry run'); });
    const code = await main(['service', '--checkout', c.checkout, '--home', c.base, '--port', String(port), '--no-wait', '--dry-run'], c.deps);
    assert.equal(code, 0, platform);
    assert.deepEqual(serviceCalls(c.calls), [], platform);
  }
});

// --- The flags, their conflicts, the help text and the README ------------------------------

// Run `main` with process.stderr captured (the usage path writes the HELP there).
async function withCapturedStderr(fn) {
  const chunks = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); return rest.length ? original.call(process.stderr, chunk, ...rest) : true; };
  try {
    return { code: await fn(), stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

test('--wait-idle/--no-wait/--restart-anyway are mutually exclusive (exit 2, usage on stderr)', async (t) => {
  const c = cli(t);
  for (const pair of [['--wait-idle', '--no-wait'], ['--wait-idle', '--restart-anyway'], ['--no-wait', '--restart-anyway'], ['--wait-idle', '5', '--no-wait']]) {
    const { code, stderr } = await withCapturedStderr(() => main(['service', '--checkout', c.checkout, '--home', c.base, ...pair], c.deps));
    assert.equal(code, 2, pair.join(' '));
    assert.match(stderr, /service takes at most one of --wait-idle\/--no-wait\/--restart-anyway/);
  }
  // A bad --wait-idle value is a usage problem too, and nothing was run.
  const { code, stderr } = await withCapturedStderr(() => main(['service', '--checkout', c.checkout, '--home', c.base, '--wait-idle', 'soon'], c.deps));
  assert.equal(code, 2);
  assert.match(stderr, /--wait-idle must be a positive number of minutes/);
  assert.deepEqual(serviceCalls(c.calls), []);
});

test('--wait-idle is `service` only', async (t) => {
  const c = cli(t);
  const { code, stderr } = await withCapturedStderr(() => main(['status', '--wait-idle'], c.deps));
  assert.equal(code, 2);
  assert.match(stderr, /--wait-idle is only for `create-memda service`/);
});

test('the help text lists all three flags and the exit-75 line', () => {
  for (const flag of ['--wait-idle', '--no-wait', '--restart-anyway']) {
    assert.match(HELP, new RegExp(flag.replace(/-/g, '\\-')), `${flag} is documented in --help`);
  }
  assert.match(HELP, /75 service not switched/);
});

test('the README documents the same three flags for `service`', () => {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  for (const flag of ['--wait-idle', '--no-wait', '--restart-anyway']) {
    assert.match(readme, new RegExp(flag.replace(/-/g, '\\-')), `${flag} is documented in the README`);
  }
  assert.match(readme, /EX_TEMPFAIL/);
  assert.match(readme, /mutually exclusive/);
});
