'use strict';

// Tests for tools/box-forward.js — the ssh-forward supervisor that re-picks the
// LAN path for a hub→box forward.
//
// Rules the file obeys:
//   * the state machine runs on an injected fake clock, fake spawn and fake
//     probe — no real sleep over 100 ms, no real ssh, no real launchctl;
//   * the probe cases use a real net.createServer on 127.0.0.1 port 0, and
//     every server is closed in after();
//   * every temp dir is removed in after();
//   * process.env.BOX_FORWARD_LAUNCHCTL is set in before() and restored in
//     after(), never at module top level.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { waitFor } = require('../tools/wait-for');

const SCRIPT = require.resolve('../tools/box-forward.js');
const bf = require('../tools/box-forward.js');

const tempDirs = [];
const openServers = [];
let launchctlDir = null;
let launchctlLog = null;
let savedLaunchctl;

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeStub(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\nset -u\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// --- fakes --------------------------------------------------------------------

// A deterministic clock: timers fire only when the test advances it, and
// pending() reports the delay each live one-shot timer is waiting for.
//
// One-shot timers and repeating timers live in separate maps, so the old
// assertions on pending() keep meaning "the state machine's own timers".
// suspend(ms) is the host sleeping: the wall clock jumps, no timer runs, and
// every deadline that passed while the host was down fires late (which is how
// a tick gap becomes visible). Ties fire in creation order, like libuv.
function makeClock(startMs = Date.parse('2026-11-06T00:00:00.000Z')) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();
  const intervals = new Map();
  const due = (target) => {
    let next = null;
    const consider = (id, timer, kind) => {
      if (timer.at > target) return;
      if (next === null || timer.at < next.at || (timer.at === next.at && id < next.id)) {
        next = { id, at: timer.at, fn: timer.fn, period: timer.period, kind };
      }
    };
    for (const [id, timer] of timers) consider(id, timer, 'timeout');
    for (const [id, timer] of intervals) consider(id, timer, 'interval');
    return next;
  };
  return {
    now: () => current,
    setTimeout: (fn, ms) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { fn, at: current + Math.max(0, ms || 0) });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    setInterval: (fn, ms) => {
      const id = nextId;
      nextId += 1;
      const period = Math.max(1, Number(ms) || 1);
      intervals.set(id, { fn, at: current + period, period });
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    pending: () => [...timers.values()].map((timer) => timer.at - current).sort((a, b) => a - b),
    pendingIntervals: () => [...intervals.values()].map((timer) => timer.at - current).sort((a, b) => a - b),
    suspend: (ms) => {
      current += Math.max(0, ms);
    },
    advance: (ms) => {
      const target = current + ms;
      for (;;) {
        const next = due(target);
        if (next === null) break;
        if (next.kind === 'interval') {
          // A repeating timer that missed ticks while the host slept fires once,
          // late, and then resumes its cadence (libuv coalesces).
          intervals.set(next.id, { fn: next.fn, period: next.period, at: Math.max(next.at, current) + next.period });
        } else {
          timers.delete(next.id);
        }
        current = Math.max(current, next.at);
        next.fn();
      }
      current = target;
    },
  };
}

// A fake ssh: an EventEmitter with a pid and a kill() that ends it
// asynchronously, exactly like a real child process. It also records how many
// of its children were ever alive at once so a test can prove the rule.
function makeFakeSpawn({ ignoreTerm = () => false } = {}) {
  const children = [];
  const alive = new Set();
  let maxAlive = 0;
  const spawnFn = (command, argv, options) => {
    const child = new EventEmitter();
    child.command = command;
    child.argv = argv;
    child.options = options;
    child.pid = 9000 + children.length;
    child.exitCode = null;
    child.signalCode = null;
    child.kills = [];
    child.kill = (signal) => {
      child.kills.push(signal);
      if (!alive.has(child)) return false;
      if (signal === 'SIGTERM' && ignoreTerm(child)) return true;
      alive.delete(child);
      child.signalCode = signal;
      setImmediate(() => child.emit('exit', null, signal));
      return true;
    };
    child.crash = (code = 255) => {
      if (!alive.has(child)) return;
      alive.delete(child);
      child.exitCode = code;
      setImmediate(() => child.emit('exit', code, null));
    };
    children.push(child);
    alive.add(child);
    maxAlive = Math.max(maxAlive, alive.size);
    return child;
  };
  return { spawnFn, children, alive, maxAlive: () => maxAlive };
}

// A probe queue: the last entry repeats forever once the queue is down to one.
function makeProbe(results) {
  const queue = [...results];
  const calls = [];
  const probe = async (args) => {
    calls.push(args);
    const result = queue.length > 1 ? queue.shift() : queue[0];
    return { ok: false, ms: 1, reason: 'refused', ...(result || {}) };
  };
  probe.calls = calls;
  return probe;
}

function makeWriters() {
  const states = [];
  const ledger = [];
  return {
    states,
    ledger,
    writeState: (state) => states.push(JSON.parse(JSON.stringify(state))),
    appendLedger: (line) => ledger.push(JSON.parse(JSON.stringify(line))),
  };
}

function optsFixture(overrides = {}) {
  return {
    verb: 'run',
    label: 'local.ctm-test-forward',
    target: 'box.example',
    lan: '192.0.2.10',
    awayPort: 2202,
    forwards: ['3599:127.0.0.1:3456'],
    user: 'tester',
    hostKeyAlias: 'box.example',
    awayPathHome: '/tmp/away-home',
    stateDir: '/tmp/box-forward-state',
    launchAgentsDir: '/tmp/box-forward-agents',
    node: '/usr/local/bin/node',
    supervisorPid: 4242,
    ...overrides,
  };
}

function makeSupervisor({ probe, clock = makeClock(), fake = makeFakeSpawn(), writers = makeWriters(), opts = optsFixture() } = {}) {
  const supervisor = bf.createSupervisor({
    opts,
    spawn: fake.spawnFn,
    probe,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    writeState: writers.writeState,
    appendLedger: writers.appendLedger,
    log: () => {},
    // The SIGKILL escalation goes through the platform seam's killTree; route it to the
    // fake child so no real OS signal ever reaches a made-up pid.
    killTree: (pid, { signal }) => {
      const child = fake.children.find((c) => c.pid === pid);
      if (child) child.kill(signal);
      return Promise.resolve({ ok: Boolean(child), method: 'pgid', forced: false });
    },
  });
  return { supervisor, clock, fake, writers, opts };
}

async function startServer(onConnection) {
  const server = net.createServer(onConnection);
  openServers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

before(() => {
  savedLaunchctl = process.env.BOX_FORWARD_LAUNCHCTL;
  launchctlDir = makeTempDir('box-forward-launchctl-');
  launchctlLog = path.join(launchctlDir, 'launchctl.log');
  process.env.BOX_FORWARD_LAUNCHCTL = writeStub(
    launchctlDir,
    'launchctl',
    `printf '%s\\n' "$@" >> ${JSON.stringify(launchctlLog)}`,
  );
});

after(async () => {
  if (savedLaunchctl === undefined) delete process.env.BOX_FORWARD_LAUNCHCTL;
  else process.env.BOX_FORWARD_LAUNCHCTL = savedLaunchctl;
  for (const server of openServers) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- The ssh argv ------------------------------------------------------

test('buildSshArgv builds the exact lan and away argv', () => {
  const opts = bf.parseArgs([
    'run',
    '--label', 'local.ctm-box-a-forward',
    '--target', 'box-a.example',
    '--lan', '192.0.2.10',
    '--away-port', '2202',
    '--forward', '3566:127.0.0.1:3456',
    '--forward', '3567:127.0.0.1:3457',
    '--user', 'alice',
    '--away-path-home', '/tmp/away-home',
  ]);
  assert.equal(opts.hostKeyAlias, 'box-a.example', '--host-key-alias defaults to --target');

  const common = [
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'HostKeyAlias=box-a.example',
    '-L', '3566:127.0.0.1:3456',
    '-L', '3567:127.0.0.1:3457',
  ];
  const lan = bf.buildSshArgv(opts, 'lan');
  assert.deepEqual(lan, [
    ...common,
    '-o', 'ProxyCommand=none',
    '-o', 'HostName=192.0.2.10',
    'alice@box-a.example',
  ]);
  assert.deepEqual(bf.buildSshArgv(opts, 'away'), [
    ...common,
    '-o', 'ProxyCommand=/bin/bash /tmp/away-home/proxy.sh 2202',
    'alice@box-a.example',
  ]);
  assert.ok(!lan.includes('-g'), 'the forwards are loopback only');
  assert.ok(!bf.buildSshArgv(opts, 'away').includes('-g'), 'the forwards are loopback only');

  // no --user: the target is the whole destination.
  const bare = bf.parseArgs([
    'run', '--label', 'local.ctm-x', '--target', 'box.example', '--lan', '10.0.0.2',
    '--away-port', '2201', '--forward', '3599:127.0.0.1:3456',
  ]);
  assert.equal(bf.buildSshArgv(bare, 'lan').at(-1), 'box.example');
  assert.ok(bf.buildSshArgv(bare, 'away').includes('ProxyCommand=/bin/bash '
    + `${bf.DEFAULT_AWAY_PATH_HOME}/proxy.sh 2201`));
});

// --- The banner probe --------------------------------------------------

test('probeSshBanner reads a real banner, times out, rejects non-ssh and reports a refusal', async () => {
  assert.equal(bf.PROBE_TIMEOUT_MS, 1500, 'the default probe timeout is 1500 ms');
  assert.equal(bf.PROBE_PORT, 22);

  const bannerPort = await startServer((socket) => socket.write('SSH-2.0-OpenSSH_9.6\r\n'));
  const ok = await bf.probeSshBanner({ host: '127.0.0.1', port: bannerPort, timeoutMs: 1000 });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.reason, '');
  assert.ok(Number.isFinite(ok.ms) && ok.ms >= 0, `ms should be a number, got ${ok.ms}`);

  const silentPort = await startServer(() => {});
  const silent = await bf.probeSshBanner({ host: '127.0.0.1', port: silentPort, timeoutMs: 80 });
  assert.equal(silent.ok, false);
  assert.equal(silent.reason, 'timeout');
  assert.ok(silent.ms >= 60, `timeout should be measured, got ${silent.ms}`);

  const httpPort = await startServer((socket) => socket.write('HTTP/1.1 200 OK\r\n\r\n'));
  const http = await bf.probeSshBanner({ host: '127.0.0.1', port: httpPort, timeoutMs: 1000 });
  assert.equal(http.ok, false);
  assert.equal(http.reason, 'not-ssh');

  const refused = await bf.probeSshBanner({ host: '127.0.0.1', port: await unusedPort(), timeoutMs: 1000 });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'refused');
});

test('a banner split across two TCP reads is still recognised', async () => {
  const port = await startServer((socket) => {
    socket.write('SSH');
    setTimeout(() => socket.write('-2.0-x\r\n'), 5);
  });
  const result = await bf.probeSshBanner({ host: '127.0.0.1', port, timeoutMs: 1000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reason, '');
});

// --- The path state machine ------------------------------------

test('a red start spawns the away path; two green ticks recycle it onto the lan', async () => {
  const probe = makeProbe([{ ok: false, reason: 'refused' }, { ok: true, ms: 5, reason: '' }]);
  const { supervisor, clock, fake, writers, opts } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  assert.equal(fake.children.length, 1, 'exactly one ssh child');
  assert.equal(fake.children[0].command, bf.SSH_BIN);
  assert.deepEqual(fake.children[0].argv, bf.buildSshArgv(opts, 'away'));
  assert.equal(supervisor.state().path, 'away');
  assert.deepEqual(clock.pending(), [bf.RECHECK_MS], 'the away path re-probes every 30 s');
  assert.equal(probe.calls.length, 1, 'the LAN is probed once at start');

  clock.advance(bf.RECHECK_MS);
  await flush();
  assert.equal(supervisor.state().upgradeStreak, 1);
  assert.equal(fake.children.length, 1, 'one green probe is not enough to switch');
  assert.deepEqual(clock.pending(), [bf.RECHECK_MS], 'and the re-probe is rescheduled');

  clock.advance(bf.RECHECK_MS);
  await flush();
  assert.equal(fake.children.length, 2, 'the second green probe recycles onto the lan');
  assert.deepEqual(fake.children[0].kills, ['SIGTERM'], 'the away ssh gets SIGTERM');
  assert.equal(fake.maxAlive(), 1, 'two ssh children are never alive at once');
  assert.deepEqual(fake.children[1].argv, bf.buildSshArgv(opts, 'lan'));
  assert.equal(supervisor.state().path, 'lan');
  assert.equal(supervisor.state().pid, fake.children[1].pid);
  assert.deepEqual(clock.pending(), [], 'the lan path does not probe');

  assert.deepEqual(writers.ledger.map((line) => [line.event, line.path, line.reason]), [
    ['spawn', 'away', 'start'],
    ['recycle', 'lan', 'lan-returned'],
    ['spawn', 'lan', 'lan-returned'],
  ]);
  await supervisor.stop();
  assert.equal(fake.maxAlive(), 1, 'still never two ssh children at once');
});

test('a green start spawns the lan path and never probes while it is alive', async () => {
  const probe = makeProbe([{ ok: true, ms: 3, reason: '' }]);
  const { supervisor, clock, fake, opts } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  assert.equal(fake.children.length, 1);
  assert.deepEqual(fake.children[0].argv, bf.buildSshArgv(opts, 'lan'));
  assert.equal(supervisor.state().path, 'lan');
  assert.equal(probe.calls.length, 1, 'exactly one probe at start');
  assert.equal(supervisor.state().lastProbe.ok, true);

  clock.advance(bf.RECHECK_MS * 5);
  await flush();
  assert.equal(probe.calls.length, 1, 'no probing while the lan ssh is alive');
  assert.equal(fake.children.length, 1, 'and no extra ssh');
  assert.deepEqual(clock.pending(), []);
  await supervisor.stop();
});

test('a recycle escalates to SIGKILL after KILL_AFTER_MS when SIGTERM is ignored', async () => {
  const probe = makeProbe([{ ok: false, reason: 'refused' }, { ok: true, ms: 1, reason: '' }]);
  const fake = makeFakeSpawn({ ignoreTerm: (child) => child.pid === 9000 });
  const { supervisor, clock } = makeSupervisor({ probe, fake });

  supervisor.start();
  await flush();
  clock.advance(bf.RECHECK_MS);
  await flush();
  clock.advance(bf.RECHECK_MS);
  await flush();

  const away = fake.children[0];
  assert.deepEqual(away.kills, ['SIGTERM'], 'SIGTERM is sent first');
  assert.equal(fake.children.length, 1, 'the replacement ssh waits for the old one to die');

  clock.advance(bf.KILL_AFTER_MS - 1);
  await flush();
  assert.deepEqual(away.kills, ['SIGTERM'], 'still inside the SIGTERM window');

  clock.advance(1);
  await flush();
  assert.deepEqual(away.kills, ['SIGTERM', 'SIGKILL'], 'SIGKILL follows KILL_AFTER_MS');
  assert.equal(fake.children.length, 2, 'and only then is the new path spawned');
  assert.equal(fake.maxAlive(), 1, 'never two ssh children alive at once');
  assert.equal(supervisor.state().path, 'lan');
  await supervisor.stop();
});

// --- Backoff -----------------------------------------------------------

test('an unexpected exit backs off 2 s, 4 s, 8 s, 16 s, then the 30 s cap', async () => {
  const probe = makeProbe([{ ok: false, reason: 'refused' }]);
  const { supervisor, clock, fake } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  assert.equal(fake.children.length, 1);

  const delays = [];
  for (let i = 0; i < 6; i += 1) {
    fake.children[i].crash(255);
    await flush();
    assert.equal(supervisor.state().path, 'down', `exit ${i} leaves the state down`);
    const pending = clock.pending();
    assert.equal(pending.length, 1, `one retry timer after exit ${i}`);
    delays.push(pending[0]);
    clock.advance(pending[0]);
    await flush();
    assert.equal(fake.children.length, i + 2, `retry ${i} spawns exactly one ssh`);
  }
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 30000, 30000]);
  await supervisor.stop();
});

test('the backoff resets after 60 s of uptime', async () => {
  const probe = makeProbe([{ ok: false, reason: 'refused' }]);
  const { supervisor, clock, fake } = makeSupervisor({ probe });

  supervisor.start();
  await flush();

  // Two quick exits push the next delay to 8000 ms.
  for (let i = 0; i < 2; i += 1) {
    fake.children[i].crash(255);
    await flush();
    const [delay] = clock.pending();
    clock.advance(delay);
    await flush();
  }
  fake.children[2].crash(255);
  await flush();
  assert.deepEqual(clock.pending(), [8000], 'the doubled delay is in effect');

  clock.advance(8000);
  await flush();
  assert.equal(fake.children.length, 4);

  // This ssh stays up for over 60 s, so the next exit starts from 2 s again.
  clock.advance(bf.BACKOFF_RESET_UPTIME_MS + 1000);
  await flush();
  fake.children[3].crash(255);
  await flush();
  assert.deepEqual(clock.pending(), [2000], 'uptime >= 60 s resets the backoff');
  await supervisor.stop();
});

// --- The LAN auth-failure hold -------------------------------------------

test('three LAN spawn failures within 5 min hold the supervisor on away for 10 min', async () => {
  const probe = makeProbe([{ ok: false, reason: 'refused' }, { ok: true, ms: 1, reason: '' }]);
  const { supervisor, clock, fake, writers } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  assert.equal(supervisor.state().path, 'away');

  // Two green ticks move it to the lan; each lan spawn then dies at once.
  clock.advance(bf.RECHECK_MS);
  await flush();
  clock.advance(bf.RECHECK_MS);
  await flush();
  assert.equal(supervisor.state().path, 'lan');

  for (let i = 0; i < 3; i += 1) {
    const lanChild = fake.children[fake.children.length - 1];
    assert.equal(supervisor.state().path, 'lan', `LAN attempt ${i + 1} is on the lan path`);
    lanChild.crash(255);
    await flush();
    const [delay] = clock.pending();
    clock.advance(delay);
    await flush();
  }

  assert.equal(
    writers.ledger.filter((line) => line.reason === 'lan-auth-failing').length,
    1,
    'the hold is recorded once, with reason lan-auth-failing',
  );
  assert.equal(supervisor.state().path, 'away', 'after the hold the supervisor is on the away path');

  // While the hold lasts, no LAN probe happens at all.
  const probesBeforeHold = probe.calls.length;
  clock.advance(bf.RECHECK_MS * 3);
  await flush();
  assert.equal(probe.calls.length, probesBeforeHold, 'no LAN probe during the hold');
  assert.equal(fake.children[fake.children.length - 1].argv.at(-1), 'tester@box.example');

  // After LAN_FAIL_HOLD_MS the probes resume and the LAN comes back.
  clock.advance(bf.LAN_FAIL_HOLD_MS);
  await flush();
  clock.advance(bf.RECHECK_MS);
  await flush();
  clock.advance(bf.RECHECK_MS);
  await flush();
  assert.ok(probe.calls.length > probesBeforeHold, 'probing resumes after the hold');
  assert.equal(supervisor.state().path, 'lan');
  await supervisor.stop();
});

// --- Refusals ----------------------------------------------------------

const VALID_RUN = [
  'run', '--label', 'local.ctm-x', '--target', 'box.example', '--lan', '192.0.2.10',
  '--away-port', '2202', '--forward', '3599:127.0.0.1:3456',
];

function argvWith(flag, value) {
  return [...VALID_RUN, flag, value];
}

test('refused arguments raise RefusedError (exit 2)', () => {
  const cases = [
    argvWith('--forward', '3456:127.0.0.1:3456'),
    argvWith('--forward', '3457:127.0.0.1:3457'),
    argvWith('--forward', '0.0.0.0:3566:127.0.0.1:3456'),
    argvWith('--forward', '*:3566:127.0.0.1:3456'),
    argvWith('--forward', '3599:0.0.0.0:3456'),
    argvWith('--forward', '3599:127.0.0.1'),
    argvWith('--away-port', '2200'),
    argvWith('--away-port', '22'),
    argvWith('--away-port', '22x'),
    argvWith('--lan', '999.168.4.43'),
    argvWith('--lan', 'not-an-ip'),
    argvWith('--lan', '192.0.2'),
    ['run', '--label', 'com.memda.box', '--target', 'box.example', '--lan', '10.0.0.1',
      '--away-port', '2201', '--forward', '3599:127.0.0.1:3456'],
    ['run', '--label', 'com.ctm.box', '--target', 'box.example', '--lan', '10.0.0.1',
      '--away-port', '2201', '--forward', '3599:127.0.0.1:3456'],
    ['run', '--label', 'Local.ctm-box', '--target', 'box.example', '--lan', '10.0.0.1',
      '--away-port', '2201', '--forward', '3599:127.0.0.1:3456'],
    ['run', '--label', 'local.box', '--target', 'box.example', '--lan', '10.0.0.1',
      '--away-port', '2201', '--forward', '3599:127.0.0.1:3456'],
  ];
  for (const argv of cases) {
    assert.throws(
      () => bf.parseArgs(argv),
      (err) => {
        assert.ok(err instanceof bf.RefusedError, `${argv.join(' ')} -> ${err.name}: ${err.message}`);
        assert.equal(err.exitCode, 2, argv.join(' '));
        return true;
      },
      argv.join(' '),
    );
  }
});

test('usage errors raise UsageError (exit 64)', () => {
  const cases = [
    ['frobnicate'],
    ['run', '--label', 'local.ctm-x'],
    ['run', '--label', 'local.ctm-x', '--target', 'box.example', '--lan', '10.0.0.1', '--away-port', '2201'],
    ['run', ...VALID_RUN.slice(1), '--bogus', 'x'],
    ['run', ...VALID_RUN.slice(1), '--label'],
  ];
  for (const argv of cases) {
    assert.throws(() => bf.parseArgs(argv), (err) => {
      assert.ok(err instanceof bf.UsageError, `${argv.join(' ')} -> ${err.name}: ${err.message}`);
      assert.equal(err.exitCode, 64, argv.join(' '));
      return true;
    }, argv.join(' '));
  }
  assert.equal(bf.parseArgs(['--help']).verb, 'help');
});

test('the CLI refuses a bad label with exit 2 and writes nothing', () => {
  const stateDir = path.join(makeTempDir('box-forward-refuse-'), 'state');
  const result = spawnSync(process.execPath, [SCRIPT, 'run', '--label', 'bad', '--state-dir', stateDir], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /refusing label 'bad'/);
  assert.equal(fs.existsSync(stateDir), false, 'nothing was spawned or written');

  const refused = spawnSync(process.execPath, [SCRIPT, 'run', '--label', 'local.ctm-x', '--target', 'box.example',
    '--lan', '10.0.0.1', '--away-port', '2201', '--forward', '3456:127.0.0.1:3456', '--state-dir', stateDir], {
    encoding: 'utf8',
  });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /refusing to forward onto local CTM port 3456/);
  assert.equal(fs.existsSync(stateDir), false);

  const usage = spawnSync(process.execPath, [SCRIPT, 'frobnicate'], { encoding: 'utf8' });
  assert.equal(usage.status, 64);
  assert.match(usage.stderr, /unknown verb 'frobnicate'/);
  assert.match(usage.stderr, /Usage:/);
});

// --- State + ledger ----------------------------------------------------

test('the state JSON and the ledger lines carry the documented fields', async () => {
  const probe = makeProbe([{ ok: false, reason: 'refused' }]);
  const { supervisor, clock, fake, writers } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  assert.equal(writers.states.length > 0, true, 'the state is written on spawn');

  const state = writers.states.at(-1);
  assert.deepEqual(Object.keys(state), [
    'label', 'path', 'pid', 'since', 'lastProbe', 'upgradeStreak', 'restarts', 'supervisorPid', 'updatedAt',
  ]);
  assert.equal(state.label, 'local.ctm-test-forward');
  assert.equal(state.path, 'away');
  assert.equal(state.pid, fake.children[0].pid);
  assert.equal(state.upgradeStreak, 0);
  assert.equal(state.restarts, 0);
  assert.equal(state.supervisorPid, 4242);
  assert.match(state.since, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  assert.deepEqual(Object.keys(state.lastProbe), ['at', 'ok', 'ms', 'reason']);
  assert.equal(state.lastProbe.ok, false);
  assert.equal(state.lastProbe.reason, 'refused');

  const line = writers.ledger[0];
  assert.deepEqual(Object.keys(line), ['at', 'event', 'path', 'pid', 'reason', 'code', 'signal']);
  assert.equal(line.event, 'spawn');
  assert.equal(line.path, 'away');
  assert.equal(line.pid, fake.children[0].pid);
  assert.equal(line.reason, 'start');
  assert.equal(line.code, null);
  assert.equal(line.signal, null);

  fake.children[0].crash(255);
  await flush();
  const exitLine = writers.ledger.at(-1);
  assert.equal(exitLine.event, 'exit');
  assert.equal(exitLine.reason, 'ssh-exit');
  assert.equal(exitLine.code, 255);
  assert.equal(writers.states.at(-1).path, 'down');
  assert.equal(writers.states.at(-1).pid, null);

  // The retry spawns a fresh ssh; stopping it records reason 'stop'.
  clock.advance(bf.BACKOFF_MIN_MS);
  await flush();
  assert.equal(fake.children.length, 2, 'the backoff retry re-spawns');
  await supervisor.stop();
  const stopLine = writers.ledger.at(-1);
  assert.equal(stopLine.event, 'exit');
  assert.equal(stopLine.reason, 'stop');
  assert.equal(stopLine.signal, 'SIGTERM');
  assert.equal(writers.states.at(-1).path, 'down');
});

test('the state file is written by temp file plus rename, and the ledger is capped', () => {
  const dir = makeTempDir('box-forward-files-');
  const state = {
    label: 'local.ctm-x', path: 'lan', pid: 12, since: '2026-11-06T00:00:00.000Z',
    lastProbe: { at: '2026-11-06T00:00:00.000Z', ok: true, ms: 4, reason: '' },
    upgradeStreak: 0, restarts: 1, supervisorPid: 7, updatedAt: '2026-11-06T00:00:00.000Z',
  };
  const file = bf.writeStateFile(dir, state);
  assert.equal(file, bf.stateFilePath(dir, 'local.ctm-x'));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), state);
  assert.deepEqual(fs.readdirSync(dir), ['local.ctm-x.json'], 'no temp file is left behind');
  assert.deepEqual(bf.readState(dir, 'local.ctm-x'), state);
  assert.equal(bf.readState(dir, 'local.ctm-missing'), null);

  assert.equal(bf.LEDGER_MAX_LINES, 2000);
  assert.equal(bf.LEDGER_KEEP_LINES, 1000);

  // appendLedgerLine writes one JSON object per line.
  const ledgerFile = bf.appendLedgerLine(dir, 'local.ctm-x', { at: 'T', event: 'spawn' });
  assert.equal(ledgerFile, bf.ledgerFilePath(dir, 'local.ctm-x'));
  assert.deepEqual(JSON.parse(fs.readFileSync(ledgerFile, 'utf8').trim()), { at: 'T', event: 'spawn' });

  // A pre-seeded ledger over the cap is trimmed to the last 1000 lines by the
  // next append, keeping the newest entry.
  const big = makeTempDir('box-forward-ledger-big-');
  const bigFile = bf.ledgerFilePath(big, 'local.ctm-x');
  const seeded = Array.from({ length: 2001 }, (_, i) => JSON.stringify({ n: i + 1 }));
  fs.writeFileSync(bigFile, `${seeded.join('\n')}\n`);
  bf.appendLedgerLine(big, 'local.ctm-x', { n: 2002 });
  const lines = fs.readFileSync(bigFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, bf.LEDGER_KEEP_LINES);
  assert.deepEqual(JSON.parse(lines.at(-1)), { n: 2002 }, 'the newest entry survives the trim');
  assert.deepEqual(JSON.parse(lines[0]), { n: 1003 });
  assert.equal(bf.capLedgerFile(bigFile), 1000, 'capping is idempotent under the cap');
});

// --- The launchd agent -------------------------------------------------

test('renderPlist runs node <script> run <args> with KeepAlive/RunAtLoad/ThrottleInterval 10', () => {
  const args = ['--label', 'local.ctm-x', '--target', 'box.example', '--lan', '10.0.0.1',
    '--away-port', '2201', '--forward', '3599:127.0.0.1:3456'];
  const text = bf.renderPlist({
    label: 'local.ctm-x', node: '/usr/local/bin/node', script: SCRIPT, args, stderrLog: '/tmp/x.log',
  });

  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text);
  assert.ok(block, 'ProgramArguments is present');
  const values = [...block[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => match[1]);
  assert.deepEqual(values, ['/usr/local/bin/node', SCRIPT, 'run', ...args]);

  assert.match(text, /<key>Label<\/key>\s*<string>local\.ctm-x<\/string>/);
  assert.match(text, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(text, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(text, /<key>StandardErrorPath<\/key>\s*<string>\/tmp\/x\.log<\/string>/);
  assert.doesNotMatch(text, /com\.(?:ctm|memda)\./);
  assert.equal((text.match(/<string>/g) || []).length, (text.match(/<\/string>/g) || []).length);

  // Absolute paths are required: the agent runs outside this repo.
  const plistArgs = bf.plistArgs(bf.parseArgs([
    'install-agent', '--label', 'local.ctm-x', '--target', 'box.example', '--lan', '10.0.0.1',
    '--away-port', '2201', '--forward', '3599:127.0.0.1:3456', '--user', 'u',
  ]));
  assert.ok(plistArgs.includes('--state-dir') && plistArgs.includes('--away-path-home'));

  if (fs.existsSync('/usr/bin/plutil')) {
    const dir = makeTempDir('box-forward-plutil-');
    const file = path.join(dir, 'local.ctm-x.plist');
    fs.writeFileSync(file, text);
    const lint = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.stderr);
  }
});

test('install-agent writes its own plist and bootstraps it through BOX_FORWARD_LAUNCHCTL', () => {
  fs.rmSync(launchctlLog, { force: true });
  const agentsDir = makeTempDir('box-forward-agents-');
  const result = spawnSync(process.execPath, [
    SCRIPT, 'install-agent',
    '--label', 'local.ctm-x',
    '--target', 'box.example',
    '--lan', '10.0.0.1',
    '--away-port', '2201',
    '--forward', '3599:127.0.0.1:3456',
    '--launch-agents-dir', agentsDir,
    '--node', '/usr/local/bin/node',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);

  const plistPath = path.join(agentsDir, 'local.ctm-x.plist');
  assert.ok(fs.existsSync(plistPath), 'the plist exists');
  const text = fs.readFileSync(plistPath, 'utf8');
  assert.match(text, /<string>run<\/string>/);
  assert.match(text, new RegExp(`<string>${SCRIPT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`));

  assert.deepEqual(fs.readFileSync(launchctlLog, 'utf8').trim().split('\n'), [
    'bootstrap', `gui/${process.getuid()}`, plistPath,
  ]);
  assert.equal(process.env.BOX_FORWARD_LAUNCHCTL, path.join(launchctlDir, 'launchctl'),
    'the real launchctl is never called');
});

test('uninstall-agent boots out the label and removes the plist', () => {
  fs.rmSync(launchctlLog, { force: true });
  const agentsDir = makeTempDir('box-forward-agents-rm-');
  const plistPath = path.join(agentsDir, 'local.ctm-x.plist');
  fs.writeFileSync(plistPath, '<plist/>');

  const result = spawnSync(process.execPath, [
    SCRIPT, 'uninstall-agent', '--label', 'local.ctm-x', '--launch-agents-dir', agentsDir,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(plistPath), false, 'the plist is removed');
  assert.deepEqual(fs.readFileSync(launchctlLog, 'utf8').trim().split('\n'), [
    'bootout', `gui/${process.getuid()}/local.ctm-x`,
  ]);

  // Idempotent: a failing bootout is tolerated.
  fs.writeFileSync(launchctlLog, '');
  process.env.BOX_FORWARD_LAUNCHCTL = path.join(launchctlDir, 'failing-launchctl');
  writeStub(launchctlDir, 'failing-launchctl', `printf 'boom\\n' >&2\nexit 5`);
  try {
    const again = spawnSync(process.execPath, [
      SCRIPT, 'uninstall-agent', '--label', 'local.ctm-x', '--launch-agents-dir', agentsDir,
    ], { encoding: 'utf8' });
    assert.equal(again.status, 0, again.stderr);
  } finally {
    process.env.BOX_FORWARD_LAUNCHCTL = path.join(launchctlDir, 'launchctl');
  }
});

// --- status -------------------------------------------------------------------

test('status prints the state JSON and exits 1 when it is missing', () => {
  const dir = makeTempDir('box-forward-status-');
  const missing = spawnSync(process.execPath, [SCRIPT, 'status', '--label', 'local.ctm-x', '--state-dir', dir], {
    encoding: 'utf8',
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no state for local\.ctm-x/);
  assert.equal(missing.stdout, '');

  bf.writeStateFile(dir, {
    label: 'local.ctm-x', path: 'lan', pid: 1, since: 'T', lastProbe: null,
    upgradeStreak: 0, restarts: 0, supervisorPid: 2, updatedAt: 'T',
  });
  const ok = spawnSync(process.execPath, [SCRIPT, 'status', '--label', 'local.ctm-x', '--state-dir', dir], {
    encoding: 'utf8',
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).path, 'lan');
});

// --- SIGTERM -----------------------------------------------------------

test('SIGTERM stops the ssh and exits 0, and stop() is clean', async () => {
  const probe = makeProbe([{ ok: false, reason: 'refused' }]);
  const { supervisor, clock, fake, writers } = makeSupervisor({ probe });
  supervisor.start();
  await flush();

  await supervisor.stop();
  assert.deepEqual(fake.children[0].kills, ['SIGTERM'], 'SIGTERM first');
  assert.equal(fake.alive.size, 0, 'the ssh is gone');
  assert.deepEqual(clock.pending(), [], 'no timer survives a stop');
  assert.equal(supervisor.state().path, 'down');
  assert.equal(writers.ledger.at(-1).reason, 'stop');

  // SIGTERM to the real CLI: the runner wires a fake ssh so no real ssh runs.
  const dir = makeTempDir('box-forward-sigterm-');
  const marker = path.join(dir, 'events.log');
  const runner = path.join(dir, 'runner.js');
  fs.writeFileSync(runner, `
'use strict';
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const bf = require(${JSON.stringify(SCRIPT)});
const marker = ${JSON.stringify(marker)};
class FakeChild extends EventEmitter {
  constructor() { super(); this.pid = 4242; this.exitCode = null; this.signalCode = null; }
  kill(signal) {
    fs.appendFileSync(marker, 'kill:' + signal + '\\n');
    this.signalCode = signal;
    setImmediate(() => this.emit('exit', null, signal));
    return true;
  }
}
bf.run(
  { label: 'local.ctm-sigterm', target: 'box.example', lan: '10.0.0.1', awayPort: 2201,
    forwards: ['3599:127.0.0.1:3456'], user: 'u', hostKeyAlias: 'box.example',
    awayPathHome: '/tmp/away', stateDir: ${JSON.stringify(dir)}, supervisorPid: process.pid },
  {
    spawn: () => new FakeChild(),
    probe: async () => ({ ok: false, ms: 1, reason: 'refused' }),
    now: Date.now,
    setTimeout, clearTimeout,
    writeState: () => {},
    appendLedger: (line) => fs.appendFileSync(marker, 'ledger:' + JSON.stringify(line) + '\\n'),
    log: () => {},
  },
);
`);

  const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitFor(
      () => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').includes('"event":"spawn"'),
      { intervalMs: 25, label: 'the runner spawns its fake ssh' },
    );
    child.kill('SIGTERM');
    const code = await new Promise((resolve) => child.once('exit', (exitCode) => resolve(exitCode)));
    assert.equal(code, 0, 'the supervisor exits 0 on SIGTERM');
    const events = fs.readFileSync(marker, 'utf8');
    assert.match(events, /kill:SIGTERM/, 'the ssh got SIGTERM before the exit');
    assert.match(events, /"reason":"stop"/, 'the stop is recorded in the ledger');
  } finally {
    try {
      child.kill('SIGKILL');
    } catch {
      /* expected: the child already exited */
    }
  }
});

// --- A host suspension is a tick gap --------------------
//
// The supervisor runs the same tick-gap rule as the hub's suspend watch: a
// wall-clock jump with no timer running means the host slept, and a forward
// that lived through it is recycled once the LAN answers again.
// clock.suspend(ms) is that jump; the first tick after it reports the gap.

// The reason string the ledger writes for a tick gap of `gapMs`.
function suspendReason(gapMs) {
  return `suspended ${Math.max(0, gapMs - bf.SUSPEND_TICK_MS)} ms`;
}

test('a 60 s tick gap records a resume and recycles the child onto the lan', async () => {
  const probe = makeProbe([{ ok: true, ms: 3, reason: '' }]);
  const { supervisor, clock, fake, writers, opts } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  assert.equal(supervisor.state().path, 'lan');
  const first = fake.children[0];
  assert.deepEqual(clock.pendingIntervals(), [bf.SUSPEND_TICK_MS], 'the suspend tick runs every 2 s');

  clock.suspend(60000); // the host slept for a minute: no timer ran
  clock.advance(bf.SUSPEND_TICK_MS);
  await flush();

  const resume = writers.ledger.find((line) => line.event === 'resume');
  assert.ok(resume, 'the resume is recorded in the ledger');
  assert.equal(resume.path, 'lan');
  assert.equal(resume.pid, first.pid);
  assert.equal(resume.reason, suspendReason(60000));
  assert.equal(resume.code, null);
  assert.equal(resume.signal, null);

  assert.equal(fake.children.length, 2, 'the ssh that lived through the sleep is replaced');
  assert.deepEqual(first.kills, ['SIGTERM'], 'SIGTERM first');
  assert.equal(fake.maxAlive(), 1, 'two ssh children are never alive at once');
  assert.deepEqual(fake.children[1].argv, bf.buildSshArgv(opts, 'lan'));
  assert.equal(supervisor.state().path, 'lan', 'the recycle lands on the lan');
  assert.equal(fake.alive.size, 1, 'exactly one ssh child is alive afterwards');
  assert.deepEqual(
    writers.ledger.slice(-3).map((line) => [line.event, line.path, line.reason]),
    [['resume', 'lan', suspendReason(60000)], ['recycle', 'lan', 'resume'], ['spawn', 'lan', 'resume']],
  );
  await supervisor.stop();
});

test('a resume polls the LAN and recycles onto the lan as soon as it answers', async () => {
  const probe = makeProbe([
    { ok: true, ms: 1, reason: '' }, // start: on the lan
    { ok: false, reason: 'refused' }, // resume +0 ms
    { ok: false, reason: 'refused' }, // +1000
    { ok: false, reason: 'refused' }, // +2000
    { ok: false, reason: 'refused' }, // +3000
    { ok: true, ms: 2, reason: '' }, // +4000: the banner is back
  ]);
  const { supervisor, clock, fake, writers, opts } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  assert.equal(supervisor.state().path, 'lan');

  clock.suspend(60000);
  clock.advance(bf.SUSPEND_TICK_MS);
  await flush();
  assert.equal(fake.children.length, 1, 'the LAN has not answered yet: no recycle');

  for (let i = 0; i < 3; i += 1) {
    clock.advance(bf.WAKE_LAN_RETRY_MS);
    await flush();
  }
  assert.equal(fake.children.length, 1, 'still waiting for the LAN at +3 s');
  assert.equal(supervisor.state().path, 'lan', 'the wait never falls back to away while it runs');
  assert.deepEqual(clock.pending(), [bf.WAKE_LAN_RETRY_MS], 'one LAN retry is pending');

  clock.advance(bf.WAKE_LAN_RETRY_MS);
  await flush();
  assert.equal(fake.children.length, 2, 'the LAN answered at +4 s: recycled');
  assert.deepEqual(fake.children[1].argv, bf.buildSshArgv(opts, 'lan'));
  assert.equal(fake.maxAlive(), 1);
  assert.ok(
    !writers.ledger.some((line) => line.event === 'spawn' && line.path === 'away'),
    'the away path is never chosen',
  );
  assert.deepEqual(
    writers.ledger.filter((line) => line.event === 'recycle').map((line) => line.reason),
    ['resume'],
  );
  await supervisor.stop();
});

test('a resume whose LAN never answers falls back to beginCycle (the away path)', async () => {
  const probe = makeProbe([{ ok: true, ms: 1, reason: '' }, { ok: false, reason: 'refused' }]);
  const { supervisor, clock, fake, writers, opts } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  assert.equal(supervisor.state().path, 'lan');
  const first = fake.children[0];

  clock.suspend(60000);
  clock.advance(bf.SUSPEND_TICK_MS);
  await flush();
  assert.equal(fake.children.length, 1, 'the dead child is still the only one');

  const retries = bf.WAKE_LAN_WAIT_MS / bf.WAKE_LAN_RETRY_MS;
  for (let i = 0; i <= retries; i += 1) {
    clock.advance(bf.WAKE_LAN_RETRY_MS);
    await flush();
  }

  assert.deepEqual(first.kills, ['SIGTERM'], 'the child is terminated when the window expires');
  assert.equal(fake.children.length, 2);
  assert.deepEqual(fake.children[1].argv, bf.buildSshArgv(opts, 'away'), 'the fallback takes today path choice');
  assert.equal(fake.maxAlive(), 1, 'two ssh children are never alive at once');
  assert.equal(supervisor.state().path, 'away');
  assert.deepEqual(
    writers.ledger.filter((line) => line.event === 'spawn').map((line) => line.reason),
    ['start', 'resume'],
  );
  await supervisor.stop();
});

test('a tick with no gap never recycles and never writes a resume', async () => {
  const probe = makeProbe([{ ok: true, ms: 1, reason: '' }]);
  const { supervisor, clock, fake, writers } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  for (let i = 0; i < 5; i += 1) {
    clock.advance(bf.SUSPEND_TICK_MS);
    await flush();
  }

  assert.equal(fake.children.length, 1, 'a 2 s tick is not a suspension');
  assert.equal(writers.ledger.filter((line) => line.event === 'resume').length, 0, 'no resume is recorded');
  assert.deepEqual(clock.pending(), [], 'nothing but the tick itself is scheduled');
  assert.deepEqual(clock.pendingIntervals(), [bf.SUSPEND_TICK_MS]);
  await supervisor.stop();
});

test('a second resume inside the LAN wait restarts the window and recycles exactly once', async () => {
  const probe = makeProbe([
    { ok: true, ms: 1, reason: '' },
    { ok: false, reason: 'refused' },
    { ok: false, reason: 'refused' },
    { ok: false, reason: 'refused' },
    { ok: false, reason: 'refused' },
    { ok: true, ms: 2, reason: '' },
  ]);
  const { supervisor, clock, fake, writers } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  const first = fake.children[0];

  // Resume #1: the LAN is still down, so the wait starts.
  clock.suspend(60000);
  clock.advance(bf.SUSPEND_TICK_MS);
  await flush();
  clock.advance(bf.WAKE_LAN_RETRY_MS);
  await flush();
  assert.equal(fake.children.length, 1, 'the LAN wait is still running');
  assert.equal(writers.ledger.filter((line) => line.event === 'resume').length, 1);

  // Resume #2 lands inside the wait window: it restarts the window and must not
  // start a second recycle cycle.
  clock.suspend(40000);
  clock.advance(bf.SUSPEND_TICK_MS);
  await flush();
  assert.equal(fake.children.length, 1, 'a second resume does not recycle on its own');
  assert.equal(writers.ledger.filter((line) => line.event === 'resume').length, 2);
  assert.equal(writers.ledger.filter((line) => line.event === 'recycle').length, 0);

  clock.advance(bf.WAKE_LAN_RETRY_MS);
  await flush();
  clock.advance(bf.WAKE_LAN_RETRY_MS);
  await flush();

  assert.equal(fake.children.length, 2, 'exactly one replacement ssh');
  assert.equal(fake.alive.size, 1, 'exactly one ssh child is alive');
  assert.equal(fake.maxAlive(), 1, 'two ssh children are never alive at once');
  assert.deepEqual(first.kills, ['SIGTERM']);
  assert.equal(writers.ledger.filter((line) => line.event === 'recycle').length, 1, 'exactly one recycle');
  await supervisor.stop();
});

test('meta: 20 resumes in one burst give exactly one recycle and one live ssh child', async () => {
  const probe = makeProbe([{ ok: true, ms: 1, reason: '' }]);
  const { supervisor, clock, fake, writers } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  const first = fake.children[0];

  // The storm: 20 resumes delivered with no probe settling in between (the
  // design's "clock thrash" — one burst, not 20 spaced wakes).
  for (let i = 0; i < 20; i += 1) {
    clock.suspend(30000);
    clock.advance(bf.SUSPEND_TICK_MS);
  }
  await flush();

  assert.equal(writers.ledger.filter((line) => line.event === 'resume').length, 20, 'every resume is recorded');
  assert.equal(writers.ledger.filter((line) => line.event === 'recycle').length, 1, 'exactly one recycle');
  assert.equal(fake.children.length, 2, 'one child at start, one replacement');
  assert.equal(fake.alive.size, 1, 'exactly one ssh child is alive');
  assert.equal(fake.maxAlive(), 1, 'two ssh children are never alive at once');
  assert.deepEqual(first.kills, ['SIGTERM']);
  await supervisor.stop();
});

test('stop() during the resume LAN wait aborts it: no spawn, no surviving timer', async () => {
  const probe = makeProbe([{ ok: true, ms: 1, reason: '' }, { ok: false, reason: 'refused' }]);
  const { supervisor, clock, fake } = makeSupervisor({ probe });

  supervisor.start();
  await flush();
  clock.suspend(60000);
  clock.advance(bf.SUSPEND_TICK_MS);
  await flush();
  assert.equal(fake.children.length, 1, 'the wait is running');

  await supervisor.stop();
  await flush();

  assert.equal(fake.children.length, 1, 'the aborted wait never spawns');
  assert.equal(supervisor.state().path, 'down');
  assert.deepEqual(clock.pending(), [], 'no timer survives the stop');
  assert.deepEqual(clock.pendingIntervals(), [], 'the suspend tick is cleared too');
});

// --- module hygiene -----------------------------------------------------------

test('tools/box-forward.js exports the documented surface and parses under node --check', async () => {
  for (const name of ['parseArgs', 'buildSshArgv', 'probeSshBanner', 'createSupervisor', 'renderPlist']) {
    assert.equal(typeof bf[name], 'function', `${name} is exported`);
  }
  assert.deepEqual(
    [bf.RECHECK_MS, bf.UPGRADE_SUCCESSES, bf.PROBE_TIMEOUT_MS, bf.KILL_AFTER_MS, bf.BACKOFF_MIN_MS,
      bf.BACKOFF_MAX_MS, bf.BACKOFF_RESET_UPTIME_MS, bf.LEDGER_MAX_LINES, bf.LAN_FAIL_HOLD_MS],
    [30000, 2, 1500, 5000, 2000, 30000, 60000, 2000, 600000],
  );
  assert.deepEqual(
    [bf.SUSPEND_TICK_MS, bf.SUSPEND_GAP_MS, bf.WAKE_LAN_WAIT_MS, bf.WAKE_LAN_RETRY_MS],
    [2000, 10000, 10000, 1000],
    'constants',
  );
  const syntax = spawnSync(process.execPath, ['--check', SCRIPT], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});
