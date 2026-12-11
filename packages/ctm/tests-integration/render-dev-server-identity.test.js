'use strict';

// Isolated integration tests for the render-lane
// isolation primitives in tests/rendering/helpers/dev-server.js -- run id
// resolution, per-run paths, and PID/birth process-group authority.
// No browser or dev server; native characterization owns a bounded child.
//
// Deliberately NOT under tests/rendering/ -- tools/lib-test-env.js:227 forces
// every file under that prefix into the e2e tier (real-browser weight), which
// would make this hermetic file run in the wrong tier and at the wrong
// timeout budget. Keeping the require path (`../rendering/helpers/dev-server`)
// is fine; only the FILE's own path matters for tiering.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { pickPortNumber } = require('../tests/helpers/server-fixture');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { createVmProcessStart } = require('../tests/helpers/render-dev-server-module-ids');

const devServer = require('../tests/rendering/helpers/dev-server.js');
// The logical-line join rule lives in the terminal helper; this file is the one harness test file
// for it (see the logical-line tests at the end).
const terminalHelpers = require('../tests/rendering/helpers/terminal-helpers.js');
const { fakeTerminalBuffer, readRowsFromFakeWindow } = require('../tests/helpers/render-terminal-buffer');
const { testFetch } = require('../../../tools/test-http');

const RUN_ID_ENV = 'CTM_RENDER_RUN_ID';
const PORT_FILE_ENV = 'CTM_RENDER_PORT_FILE';
const LOG_FILE_ENV = 'CTM_RENDER_LOG_FILE';

test('port availability uses an in-process bind even when a child probe would time out', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../tests/rendering/helpers/dev-server.js'), 'utf8');
  const bindProbe = vm.runInNewContext(`(${extractFunctionSource(source, '_canBindPort').text})`, {
    net,
    process: { execPath: process.execPath },
    spawnSync: () => ({ status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }),
  });
  const reservation = net.createServer();
  await new Promise((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  try {
    assert.equal(await bindProbe(port), false, 'an actual listener must remain occupied');
  } finally {
    await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  }
  assert.equal(await bindProbe(port), true, 'a freed port must not depend on spawning a child before a deadline');
});

// Saved/restored around every test -- never set at module top level (repo
// test hygiene H-rule): these three env vars are the run's whole identity.
let savedEnv;

test.beforeEach(() => {
  savedEnv = {
    [RUN_ID_ENV]: process.env[RUN_ID_ENV],
    [PORT_FILE_ENV]: process.env[PORT_FILE_ENV],
    [LOG_FILE_ENV]: process.env[LOG_FILE_ENV],
  };
  delete process.env[RUN_ID_ENV];
  delete process.env[PORT_FILE_ENV];
  delete process.env[LOG_FILE_ENV];
});

test.afterEach(() => {
  for (const key of [RUN_ID_ENV, PORT_FILE_ENV, LOG_FILE_ENV]) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

// (a) two resolveRunId() calls in one process agree.
test('(a) resolveRunId(): two calls in the same process agree, whether generated or pinned', () => {
  const first = devServer.resolveRunId();
  const second = devServer.resolveRunId();
  assert.equal(first, second, 'a freshly-generated run id must be stable across calls in the same process');
  assert.equal(process.env[RUN_ID_ENV] !== undefined, true, 'resolveRunId() must write the generated id back into process.env');

  delete process.env[RUN_ID_ENV];
  process.env[RUN_ID_ENV] = 'pinned-run-id';
  assert.equal(devServer.resolveRunId(), 'pinned-run-id');
  assert.equal(devServer.resolveRunId(), 'pinned-run-id');
});

// (b) two DevServer "instances" -- modeled here as the same process with two
// different CTM_RENDER_RUN_ID values in turn, since dev-server.js's identity
// is entirely a function of that one env var, never cached beyond it -- write
// different port files/logs/dataDirs, and NEITHER ever collapses to the old
// unsuffixed literal.
test('(b) two different run ids produce different port file / log file / dataDir paths, never the unsuffixed literal', () => {
  process.env[RUN_ID_ENV] = 'identity-a';
  const a = { port: devServer.PORT_FILE, log: devServer.LOG_FILE, data: devServer.DATA_DIR };

  delete process.env[RUN_ID_ENV];
  process.env[RUN_ID_ENV] = 'identity-b';
  const b = { port: devServer.PORT_FILE, log: devServer.LOG_FILE, data: devServer.DATA_DIR };

  assert.notEqual(a.port, b.port);
  assert.notEqual(a.log, b.log);
  assert.notEqual(a.data, b.data);

  assert.match(a.port, /identity-a/);
  assert.match(a.log, /identity-a/);
  assert.match(a.data, /identity-a/);
  assert.match(b.port, /identity-b/);
  assert.match(b.log, /identity-b/);
  assert.match(b.data, /identity-b/);

  const unsuffixedPort = path.join(os.tmpdir(), 'ctm-render-test-port');
  const unsuffixedLog = path.join(os.tmpdir(), 'ctm-render-test-server.log');
  for (const info of [a, b]) {
    assert.notEqual(info.port, unsuffixedPort);
    assert.notEqual(info.log, unsuffixedLog);
  }
});

// (c) Numeric port allocation is never process ownership.  All dependencies
// here are inert spies: this test never calls lsof or process.kill.
test('(c) recorded process signals fail closed for foreign, stale, and missing births', () => {
  const signals = [];
  const originalStart = devServer._processStart;
  const originalSignal = devServer._killProcessGroup;
  devServer._processStart = (pid) => ({ 7001: 'owned-birth', 7002: 'foreign-birth' })[pid] || null;
  devServer._killProcessGroup = (pid, signal) => signals.push({ pid, signal });
  try {
    assert.equal(devServer._signalRecordedProcess({ pid: 7002, start: 'owned-birth' }, 'SIGKILL'), false);
    assert.equal(devServer._signalRecordedProcess({ pid: 7001, start: 'stale-birth' }, 'SIGKILL'), false);
    assert.equal(devServer._signalRecordedProcess({ pid: 7001 }, 'SIGKILL'), false);
    assert.deepEqual(signals, [], 'unverified records must never signal a foreign or reused PID');
    assert.equal(devServer._signalRecordedProcess({ pid: 7001, start: 'owned-birth', pgid: 7001 }, 'SIGTERM'), true);
    assert.deepEqual(signals, [{ pid: 7001, signal: 'SIGTERM' }]);
  } finally {
    devServer._processStart = originalStart;
    devServer._killProcessGroup = originalSignal;
  }
});

test('(c-2) a dead leader with a live group is explicit unresolved cleanup, never a bare group signal', () => {
  const signals = [];
  const unresolved = [];
  const originalStart = devServer._processStart;
  const originalSignal = devServer._killProcessGroup;
  const originalGroupState = devServer._processGroupState;
  const originalUnresolved = devServer._reportUnresolvedCleanup;
  devServer._processStart = () => null;
  devServer._killProcessGroup = (pid, signal) => signals.push({ pid, signal });
  devServer._processGroupState = () => 'alive';
  devServer._reportUnresolvedCleanup = (record, reason) => unresolved.push({ record, reason });
  try {
    const record = { pid: 7003, start: 'gone-birth', pgid: 7003 };
    assert.equal(devServer._signalRecordedProcess(record, 'SIGKILL'), false);
    assert.deepEqual(signals, []);
    assert.deepEqual(unresolved, [{ record, reason: 'leader_identity_unverified' }]);
  } finally {
    devServer._processStart = originalStart;
    devServer._killProcessGroup = originalSignal;
    devServer._processGroupState = originalGroupState;
    devServer._reportUnresolvedCleanup = originalUnresolved;
  }
});

test('(c-2b) a verified leader cannot authorize a different recorded process group', () => {
  const signals = [];
  const originalStart = devServer._processStart;
  const originalSignal = devServer._killProcessGroup;
  devServer._processStart = () => 'owned-birth';
  devServer._killProcessGroup = (pid, signal) => signals.push({ pid, signal });
  try {
    assert.equal(devServer._signalRecordedProcess({ pid: 7004, start: 'owned-birth', pgid: 7999 }, 'SIGTERM'), false);
    assert.deepEqual(signals, []);
  } finally {
    devServer._processStart = originalStart;
    devServer._killProcessGroup = originalSignal;
  }
});

test('(c-2c) PID 1 and the harness process are never process-group signal or probe targets', () => {
  const calls = [];
  const originalKill = process.kill;
  const originalStart = devServer._processStart;
  process.kill = (...args) => calls.push(args);
  devServer._processStart = (pid) => `birth-${pid}`;
  try {
    for (const pid of [1, process.pid]) {
      assert.equal(devServer._signalRecordedProcess({ pid, start: `birth-${pid}`, pgid: pid }, 'SIGKILL'), false);
      assert.equal(devServer._processGroupState(pid), 'unknown');
      devServer._killProcessGroup(pid, 'SIGTERM');
    }
    assert.deepEqual(calls, [], 'PID 1/self must not reach process.kill, including a negative process-group target');
  } finally {
    process.kill = originalKill;
    devServer._processStart = originalStart;
  }
});

function boundedNativeChild({ earlyExit = false } = {}) {
  const source = earlyExit ? 'process.exit(0);' : "const lifetime = 1500; setTimeout(() => process.exit(0), lifetime); process.stdout.write('READY\\n');";
  const child = spawn(process.execPath, ['-e', source], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let closed = false;
  const close = new Promise((resolve) => {
    child.once('close', (code, signal) => { closed = true; resolve({ code, signal }); });
  });
  const ready = new Promise((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('READY\n')) resolve();
    });
    child.stderr.once('data', (chunk) => reject(new Error(`native child stderr before READY: ${chunk}`)));
    child.once('error', reject);
    child.once('close', (code, signal) => reject(new Error(`native child closed before READY: ${code}/${signal}`)));
  });
  return { child, close, ready, isClosed: () => closed };
}

test('(c-2d) native owned process-group characterization records immediate signal-zero observations', async () => {
  const { child, close, ready, isClosed } = boundedNativeChild();
  let record = null;
  try {
    await ready;
    const pid = child.pid;
    const birth = devServer._processStart(pid);
    assert.equal(typeof birth, 'string');
    assert.ok(birth, 'native child must provide a birth identity before guarded cleanup');
    record = { pid, start: birth, pgid: pid };
    assert.equal(devServer._signalRecordedProcess(record, 'SIGKILL'), true);

    const observations = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = devServer._processGroupState(pid);
      observations.push(state);
      if (state !== 'alive') break;
    }
    console.log(`[render-test] native owned-group characterization: ${JSON.stringify({ pid, birth, observations })}`);

    await close;
    assert.equal(isClosed(), true, 'native child must close after guarded SIGKILL');
    assert.equal(devServer._processGroupState(pid), 'absent', 'closed native process group must be absent');
  } finally {
    if (record && !isClosed()) {
      devServer._signalRecordedProcess(record, 'SIGKILL');
    }
    await close;
  }
});

test('(c-2d-z) Darwin zombie-only process group is absent, not unknown (macOS EPERM characterization)', { skip: process.platform !== 'darwin' && 'darwin only: macOS EPERM zombie process-group semantics' }, async () => {
  // The child holds a pipe write end; EOF on the parent's read end means it is exiting (E/Z).
  // Keep the Perl parent alive on stdin so the zombie remains observable until this test releases it.
  const parent = spawn('perl', ['-e', '$|=1; pipe(my $r, my $w); my $p=fork(); if(!$p){ close $r; setpgrp(0,0); exit 0 } close $w; my $x=<$r>; print "$p\\n"; my $release=<STDIN>; waitpid($p,0);'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const parentClose = new Promise((resolve, reject) => {
    parent.once('close', (code, signal) => resolve({ code, signal }));
    parent.once('error', reject);
  });
  const pidReady = new Promise((resolve, reject) => {
    let out = '';
    parent.stdout.setEncoding('utf8');
    parent.stdout.on('data', (chunk) => { out += chunk; if (out.includes('\n')) resolve(Number(out.trim())); });
    parent.once('close', () => reject(new Error('perl parent closed before printing the child pid')));
  });
  try {
    const pid = await pidReady;
    assert.ok(Number.isInteger(pid) && pid > 1);
    // Pipe EOF only means the child's fds closed mid-exit; wait for the member to actually be a zombie.
    await pollUntil(
      () => { try { return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); } catch { /* expected: ps exits 1 when the pid is gone */ return ''; } },
      (stat) => stat.startsWith('Z'),
      'the forked child to become a zombie',
    );
    assert.equal(devServer._processGroupState(pid), 'absent');
  } finally {
    parent.stdin.end();
    await parentClose;
  }
});

// A successful snapshot that lists NO member of the group is a macOS terminating state, not an
// unknown one -- after SIGKILL of a group whose leader already exited, kill(-pgid, 0) answers EPERM
// while `ps -axo pid=,pgid=,uid=,stat=` can list nothing until the kernel answers ESRCH. Nothing
// in such a group is signalable, so it reads 'absent' (a teardown red). A FAILED snapshot (null) is not
// evidence of anything and stays 'unknown'; every detail line carries snapshotMs so the next occurrence
// says whether `ps` was slow.
test('(c-2d-e) EPERM group state is absent for a terminating group: all members Z/E, or no members at all', () => {
  const originalKill = process.kill;
  const originalSnapshot = devServer._processGroupMembershipSnapshot;
  const originalWarn = console.warn;
  const uid = process.getuid();
  const cases = [
    [[{ pid: 90001, pgid: 90001, uid, stat: 'S' }], 'unknown'],
    [[], 'absent'],
    [null, 'unknown'],
    [[{ pid: 90001, pgid: 90001, uid: uid + 1, stat: 'Z' }], 'unknown'],
    [[{ pid: 90001, pgid: 90001, uid, stat: 'Z' }, { pid: 90002, pgid: 90001, uid, stat: 'S' }], 'unknown'],
    [[{ pid: 90001, pgid: 90001, uid, stat: '?Es' }, { pid: 90002, pgid: 90001, uid, stat: '?E' }, { pid: 90003, pgid: 90001, uid, stat: 'Z' }], 'absent'],
  ];
  process.kill = () => { const error = new Error('operation not permitted'); error.code = 'EPERM'; error.errno = -1; throw error; };
  const warnings = [];
  console.warn = (message) => warnings.push(String(message));
  try {
    for (const [members, expected] of cases) {
      devServer._processGroupMembershipSnapshot = () => members;
      assert.equal(devServer._processGroupState(90001), expected, JSON.stringify(members));
    }
    const detailOf = (pattern) => {
      const line = warnings.find((message) => pattern.test(message));
      assert.ok(line, `expected a warn matching ${pattern}, got ${JSON.stringify(warnings)}`);
      return JSON.parse(line.slice(line.indexOf('{')));
    };
    const noMembers = detailOf(/process-group exiting \(EPERM, no members\)/);
    assert.deepEqual(
      { pgid: noMembers.pgid, code: noMembers.code, errno: noMembers.errno, members: noMembers.members },
      { pgid: 90001, code: 'EPERM', errno: -1, members: [] },
    );
    assert.equal(typeof noMembers.snapshotMs, 'number', 'the detail times the ps snapshot');
    assert.ok(noMembers.snapshotMs >= 0);
    const unknown = detailOf(/process-group state unknown/);
    assert.equal(typeof unknown.snapshotMs, 'number', 'an unknown state also reports its snapshot duration');
    assert.deepEqual(unknown.members, [{ pid: 90001, pgid: 90001, uid, stat: 'S' }], 'the first unknown case is the live-member one');
  } finally {
    process.kill = originalKill;
    console.warn = originalWarn;
    devServer._processGroupMembershipSnapshot = originalSnapshot;
  }
});

// Diagnostic: a server leader can exit (its `close` logged) yet the group still reads 'alive' at the
// end of the SIGKILL window, while the report names no surviving member -- so the cause cannot be
// determined. A `group_survived_kill` refusal must name the survivors; nothing else about the cleanup
// decision, timing, signal or return value changes.
test('(c-2g) a group_survived_kill refusal reports the surviving group members', async () => {
  const originalGroupState = devServer._processGroupState;
  const originalSignal = devServer._signalRecordedProcess;
  const originalReport = devServer._reportUnresolvedCleanup;
  const originalSurvivors = devServer._processGroupSurvivorDetail;
  const reports = [];
  const scanned = [];
  const survivors = [{ pid: 42000, ppid: 1, pgid: 42000, stat: 'Zs', etime: '00:04', command: 'node --test after-leader-close.js' }];
  devServer._processGroupState = () => 'alive';
  devServer._signalRecordedProcess = () => true;
  devServer._reportUnresolvedCleanup = (record, reason, extra) => reports.push({ record, reason, extra });
  devServer._processGroupSurvivorDetail = (pgid) => { scanned.push(pgid); return survivors; };
  try {
    const record = { pid: 42000, start: 'gate-birth', pgid: 42000 };
    // graceMs 0: the two windows are the harness's own budget and are not what this test observes, so each
    // absence read resolves immediately (no wall-clock wait, no timer) and the refusal is reached at once.
    assert.equal(await devServer._cleanupRecordedProcess(record, { graceMs: 0 }), false,
      'a group that is still there is still a refused cleanup');
    assert.deepEqual(reports, [{ record, reason: 'group_survived_kill', extra: { survivors } }],
      'the refusal names the surviving members, so a leader that already exited is diagnosable');
    assert.deepEqual(scanned, [42000], 'the survivor scan runs on the recorded group id');
  } finally {
    devServer._processGroupState = originalGroupState;
    devServer._signalRecordedProcess = originalSignal;
    devServer._reportUnresolvedCleanup = originalReport;
    devServer._processGroupSurvivorDetail = originalSurvivors;
  }
});

// ONLY a `group_survived_kill` refusal is enriched. Every other reason keeps the pre-existing report
// exactly -- the bare record, no `survivors` key -- and never even scans the process table for one.
test('(c-2h) refusals other than group_survived_kill carry no survivors detail and scan nothing', async () => {
  const originalGroupState = devServer._processGroupState;
  const originalSignal = devServer._signalRecordedProcess;
  const originalSurvivors = devServer._processGroupSurvivorDetail;
  const originalError = console.error;
  const lines = [];
  const scanned = [];
  const cases = [
    { reason: 'leader_identity_unverified', signal: () => false, state: () => 'alive' },
    { reason: 'group_presence_unknown', signal: () => true, state: () => 'unknown' },
  ];
  console.error = (message) => lines.push(String(message));
  devServer._processGroupSurvivorDetail = (pgid) => { scanned.push(pgid); return []; };
  try {
    for (const scenario of cases) {
      lines.length = 0;
      devServer._processGroupState = scenario.state;
      devServer._signalRecordedProcess = scenario.signal;
      const record = { pid: 7005, start: 'gate-birth', pgid: 7005 };
      assert.equal(await devServer._cleanupRecordedProcess(record, { graceMs: 0 }), false);
      const line = lines.find((message) => message.startsWith('[render-test] unresolved owned-process cleanup'));
      assert.ok(line, `${scenario.reason}: expected a cleanup refusal report`);
      assert.match(line, new RegExp(`cleanup \\(${scenario.reason}\\)`), 'the report keeps its own reason');
      assert.deepEqual(JSON.parse(line.slice(line.indexOf('{'))), record,
        `${scenario.reason}: the logged report is exactly the bare record, with no survivors key`);
    }
    assert.deepEqual(scanned, [], 'no refusal other than group_survived_kill ever scans for survivors');
  } finally {
    devServer._processGroupState = originalGroupState;
    devServer._signalRecordedProcess = originalSignal;
    devServer._processGroupSurvivorDetail = originalSurvivors;
    console.error = originalError;
  }
});

// The reader itself, against real process groups (no fakes): a detached child is its own group
// leader, so its pid IS its pgid and it is the only member; this process and PID 1 are never probed.
test('(c-2i) _processGroupSurvivorDetail names a real detached child group and never probes this process', async () => {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const closed = new Promise((resolve) => child.once('close', resolve));
  try {
    assert.ok(Number.isInteger(child.pid) && child.pid > 1, 'the detached child must have a real pid');
    const survivors = devServer._processGroupSurvivorDetail(child.pid);
    assert.ok(Array.isArray(survivors), `the group read must not be null (ps failed): ${JSON.stringify(survivors)}`);
    assert.equal(survivors.length, 1, JSON.stringify(survivors));
    assert.equal(survivors[0].pid, child.pid);
    assert.equal(survivors[0].pgid, child.pid);
    assert.match(survivors[0].command, /sleep/, 'the surviving member is named by its command line');
  } finally {
    // The test owns exactly this pid; it is never left running.
    child.kill('SIGKILL');
    await closed;
  }
  assert.deepEqual(devServer._processGroupSurvivorDetail(process.pid), [], 'this process is never its own probe target');
  assert.deepEqual(devServer._processGroupSurvivorDetail(1), [], 'PID 1 is never a probe target');
});

test('(c-2e) null or throwing birth lookup still awaits the bounded owned child without unverified signals', async () => {
  for (const lookup of [() => null, () => { throw new Error('controlled birth failure'); }]) {
    const { child, close, ready, isClosed } = boundedNativeChild();
    const originalStart = devServer._processStart;
    const originalSignal = devServer._killProcessGroup;
    const signals = [];
    try {
      await ready;
      devServer._processStart = lookup;
      devServer._killProcessGroup = (...args) => signals.push(args);
      let birth;
      try { birth = devServer._processStart(child.pid); } catch (error) { assert.match(error.message, /controlled birth failure/); }
      assert.equal(devServer._signalRecordedProcess({ pid: child.pid, start: birth, pgid: child.pid }, 'SIGKILL'), false);
      assert.deepEqual(signals, []);
    } finally {
      devServer._processStart = originalStart;
      devServer._killProcessGroup = originalSignal;
      await close;
    }
    assert.equal(isClosed(), true, 'self-bounded child closes even without a usable birth record');
  }
});

test('(c-2f) native child early exit rejects readiness and settles close', async () => {
  const { ready, close, isClosed } = boundedNativeChild({ earlyExit: true });
  try { await assert.rejects(ready, /closed before READY/); }
  finally { await close; }
  assert.equal(isClosed(), true);
});

test('(c-3) startup retries only tagged collisions and closes every failed reservation', async () => {
  const order = [];
  let reservations = 0;
  const reservePair = async () => {
    const id = ++reservations;
    return {
      id,
      closeMemda: async () => order.push(`close-memda-${id}`),
      closeCtm: async () => order.push(`close-ctm-${id}`),
      closeAll: async () => order.push(`close-all-${id}`),
    };
  };
  const collision = Object.assign(new Error('observed collision'), { code: 'EADDRINUSE', renderPortCollision: true });
  const result = await devServer._startReservedPair({
    reservePair,
    startFake: async (pair) => { order.push(`fake-${pair.id}`); if (pair.id === 1) throw collision; },
    startCtm: async (pair) => { order.push(`ctm-${pair.id}`); return pair.id; },
    attempts: 2,
  });
  assert.equal(result, 2);
  assert.deepEqual(order, ['close-memda-1', 'fake-1', 'close-all-1', 'close-memda-2', 'fake-2', 'close-ctm-2', 'ctm-2', 'close-all-2']);
});

test('(c-4) startup propagates non-collisions and finite collision exhaustion', async () => {
  const closeAll = [];
  const reservePair = async () => ({ closeMemda: async () => {}, closeCtm: async () => {}, closeAll: async () => closeAll.push(1) });
  await assert.rejects(
    devServer._startReservedPair({ reservePair, startFake: async () => { throw new Error('health timeout'); }, startCtm: async () => {} }),
    /health timeout/,
  );
  const collision = Object.assign(new Error('collision'), { code: 'EADDRINUSE', renderPortCollision: true });
  await assert.rejects(
    devServer._startReservedPair({ reservePair, startFake: async () => { throw collision; }, startCtm: async () => {}, attempts: 2 }),
    /Could not start a free CTM render-test port pair/,
  );
  assert.equal(closeAll.length, 3);
});

test('(c-5) an unbindable reserved Memda port with no listener is a retryable collision', async () => {
  const realWait = devServer._waitForPortFree;
  const realPids = devServer._listenerPids;
  devServer._waitForPortFree = async () => false;
  devServer._listenerPids = () => [];
  try {
    let reservations = 0;
    const reservePair = async () => {
      const id = ++reservations;
      return { id, closeMemda: async () => {}, closeCtm: async () => {}, closeAll: async () => {} };
    };
    const result = await devServer._startReservedPair({
      reservePair,
      startFake: async (pair) => { if (pair.id === 1) await devServer._startFakeMemdaServer(45201, os.tmpdir()); },
      startCtm: async (pair) => pair.id,
      attempts: 2,
    });
    assert.equal(result, 2);
    assert.equal(reservations, 2);

    let caught;
    try {
      await devServer._startFakeMemdaServer(45201, os.tmpdir());
    } catch (e) { caught = e; }
    assert.equal(caught?.code, 'EADDRINUSE');
    assert.equal(caught?.renderPortCollision, true);
    assert.match(caught.message, /no listener: ephemeral socket/);

    devServer._listenerPids = () => ['123'];
    await assert.rejects(devServer._startFakeMemdaServer(45201, os.tmpdir()), /listener pid 123/);

    devServer._listenerPids = () => [];
    await assert.rejects(
      devServer._startReservedPair({
        reservePair,
        startFake: async () => { await devServer._startFakeMemdaServer(45201, os.tmpdir()); },
        startCtm: async () => {},
        attempts: 2,
      }),
      /Could not start a free CTM render-test port pair/,
    );
  } finally {
    devServer._waitForPortFree = realWait;
    devServer._listenerPids = realPids;
  }
});

// (d) the resolved port-file/log-file paths are never the historical
// unsuffixed literal, across a spread of run-id shapes (including the gate's
// own `gate-<pid>-<phase>` shape and the curated chain's `<id>-1..4` shape) --
// resolveRunId() never falls back to a 'default' id with an empty suffix.
test('(d) resolved paths are never the unsuffixed literal, for any run id shape', () => {
  const unsuffixedPort = path.join(os.tmpdir(), 'ctm-render-test-port');
  const unsuffixedLog = path.join(os.tmpdir(), 'ctm-render-test-server.log');
  const shapes = ['gate-12345-ctm-render-smoke-image', 'curated-1', 'curated-4', 'shape-a', 'shape-b'];
  for (const runId of shapes) {
    delete process.env[RUN_ID_ENV];
    process.env[RUN_ID_ENV] = runId;
    assert.notEqual(devServer.PORT_FILE, unsuffixedPort, `run id ${runId} must not resolve to the unsuffixed port file`);
    assert.notEqual(devServer.LOG_FILE, unsuffixedLog, `run id ${runId} must not resolve to the unsuffixed log file`);
    assert.match(devServer.PORT_FILE, new RegExp(runId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  // No run id set at all: resolveRunId() must self-initialize rather than
  // ever returning an empty/absent suffix.
  delete process.env[RUN_ID_ENV];
  assert.notEqual(devServer.PORT_FILE, unsuffixedPort);
  assert.notEqual(devServer.LOG_FILE, unsuffixedLog);
});

// (e) Exercises the real lifecycle and reservation functions in an isolated
// VM. A scoped net wrapper injects one adjacent-bind EADDRINUSE while every
// successful reservation remains a real socket; mkdir then fails before spawn.
async function runScopedMkdirFailure({ forceAdjacentCollision, suppressCloseAll = false, expectLeakedReservation = false }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-reservation-'));
  const dataDir = path.join(tmpDir, 'data');
  const capturedPorts = [];
  const servers = [];
  let collisionInjected = false;
  let spawnCalls = 0;
  const source = fs.readFileSync(path.join(__dirname, '../tests/rendering/helpers/dev-server.js'), 'utf8');
  const functionSource = name => extractFunctionSource(source, name).text;
  const scopedNet = {
    createServer(...args) {
      const server = net.createServer(...args);
      servers.push(server);
      const realListen = server.listen;
      server.listen = function scopedListen(port, host, callback) {
        if (forceAdjacentCollision && !collisionInjected && Number.isInteger(port)
          && capturedPorts.length === 1 && port === capturedPorts[0] + 1) {
          collisionInjected = true;
          queueMicrotask(() => server.emit('error', Object.assign(new Error('fixture adjacent collision'), { code: 'EADDRINUSE' })));
          return server;
        }
        return realListen.call(this, port, host, callback);
      };
      server.on('listening', () => {
        const address = server.address();
        if (address && typeof address.port === 'number') capturedPorts.push(address.port);
      });
      return server;
    },
  };
  const context = {
    net: scopedNet,
    fs: {
      rmSync() {},
      mkdirSync(dir) {
        if (dir === dataDir) throw new Error('injected mkdir failure');
        throw new Error(`unexpected mkdir: ${dir}`);
      },
    },
    process: { env: { [RUN_ID_ENV]: 'fixture', [PORT_FILE_ENV]: path.join(tmpDir, 'ports'), [LOG_FILE_ENV]: path.join(tmpDir, 'log') } },
    _getPortFile: () => path.join(tmpDir, 'ports'),
    _getLogFile: () => path.join(tmpDir, 'log'),
    _getDataDir: () => dataDir,
    resolveRunId: () => 'fixture',
    resolveServerRoot: () => { throw new Error('resolveServerRoot ran after mkdir failure'); },
    _renderEnv: () => { throw new Error('_renderEnv ran after mkdir failure'); },
    reapOrphanedFakeMemdaHelpers: async () => {},
    _cleanupRecordedProcess: async record => record === null,
    spawn: () => { spawnCalls++; assert.fail('globalSetup must not spawn a process'); },
    console,
    setTimeout,
    clearTimeout,
  };
  context._reservePort = vm.runInNewContext(`(${functionSource('_reservePort')})`, context);
  context._reserveFreePortPair = vm.runInNewContext(`(${functionSource('_reserveFreePortPair')})`, context);
  context._startReservedPair = vm.runInNewContext(`(${functionSource('_startReservedPair')})`, context);
  const startReservedPair = context._startReservedPair;
  context._startReservedPair = options => startReservedPair({
    ...options,
    reservePair: async () => {
      const pair = await context._reserveFreePortPair();
      if (suppressCloseAll) pair.closeAll = async () => {};
      return pair;
    },
  });
  context.globalSetup = vm.runInNewContext(`(${functionSource('globalSetup')})`, context);
  try {
    await assert.rejects(context.globalSetup(), /injected mkdir failure/);
    assert.equal(collisionInjected, forceAdjacentCollision);
    assert.equal(spawnCalls, 0);
    const assertReservationsBindable = async () => {
      for (const port of capturedPorts) {
        await new Promise((resolve, reject) => {
          const probe = net.createServer();
          probe.once('error', err => reject(new Error(`port ${port} remained occupied after globalSetup rejected: ${err.message}`)));
          probe.listen(port, '127.0.0.1', () => probe.close(resolve));
        });
      }
    };
    if (expectLeakedReservation) {
      await assert.rejects(assertReservationsBindable(), /remained occupied/);
    } else {
      await assertReservationsBindable();
    }
    return [...capturedPorts];
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    })));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('(e) globalSetup releases every reserved port if fs.mkdirSync throws before the real binds', async () => {
  const collidedPorts = await runScopedMkdirFailure({ forceAdjacentCollision: true });
  assert.ok(collidedPorts.length >= 3, `expected the abandoned first reservation plus a final pair, got: ${JSON.stringify(collidedPorts)}`);
  assert.equal(collidedPorts.at(-1), collidedPorts.at(-2) + 1, 'the final successful reservations must be adjacent');

  const controlPorts = await runScopedMkdirFailure({ forceAdjacentCollision: false });
  assert.ok(controlPorts.length >= 2);
  assert.equal(controlPorts.at(-1), controlPorts.at(-2) + 1, 'the positive-control final reservations must be adjacent');
  const negativeControlPorts = await runScopedMkdirFailure({
    forceAdjacentCollision: true,
    suppressCloseAll: true,
    expectLeakedReservation: true,
  });
  assert.ok(negativeControlPorts.length >= 3);
  assert.equal(negativeControlPorts.at(-1), negativeControlPorts.at(-2) + 1);
});

// ---------------------------------------------------------------------------
// The render port-pair reservation. Both cases extract the real
// function text and drive it in an isolated vm context -- the same idiom as case (e) above -- so the
// reservation primitive and the lease source are injected rather than observed on a live host.
// ---------------------------------------------------------------------------
function _reservePairVm({ env = {}, reservePort, requireImpl }) {
  const source = fs.readFileSync(path.join(__dirname, '../tests/rendering/helpers/dev-server.js'), 'utf8');
  const context = {
    net,
    console,
    process: { env },
    setTimeout,
    clearTimeout,
    _reservePort: reservePort,
    ...(requireImpl ? { require: requireImpl } : {}),
  };
  return vm.runInNewContext(`(${extractFunctionSource(source, '_reserveFreePortPair').text})`, context);
}

// (f) When the first reservation IS port 65535, `first.port + 1` is 65536 and
// _reservePort(65536) throws RangeError ERR_SOCKET_BAD_PORT -- not EADDRINUSE, so the retry loop
// rethrew it instead of retrying. It must release and retry.
test('(f) a first reservation at 65535 is released and retried; _reservePort is never asked for 65536', async () => {
  const calls = [];
  const closed = [];
  const pair = await _reservePairVm({
    reservePort: async (port) => {
      calls.push(port);
      const assigned = calls.length === 1 ? 65535 : 45000 + calls.length;
      return { port: assigned, close: async () => { closed.push(assigned); } };
    },
  })();
  assert.equal(calls.includes(65536), false, '_reservePort must never be called with 65536');
  assert.ok(calls.every((port) => port <= 65535), `every bind request stays inside the port range: ${JSON.stringify(calls)}`);
  assert.deepEqual(closed, [65535], 'the 65535 reservation is released before the retry');
  assert.equal(pair.port, 45002);
  assert.equal(pair.memdaPort, 45003, 'the retry holds its own port + 1');
  // The mechanism behind the skip -- the top of the range is not a legal listen() argument, so
  // _reservePort(65536) rejects with RangeError ERR_SOCKET_BAD_PORT rather than EADDRINUSE and the
  // loop cannot retry it -- is covered by the two assertions above: the skip is exactly what keeps
  // 65536 out of `calls`, so no literal-port bind is attempted here.
  // Unchanged return shape: closeAll releases both halves of the successful pair, nothing else.
  await pair.closeAll();
  assert.deepEqual(closed, [65535, pair.port, pair.memdaPort]);
});

// (g) With a reservation in the process the pair comes from the broker lease, whose block
// (30000-30959, tools/test-slot-broker.js PORT_BASE) is outside every OS ephemeral range a later listen(0) draws from --
// that is what makes a same-port fake Memda respawn safe. Without one, listen(0) stays the source.
test('(g) the pair comes from the broker lease when the process has one, from listen(0) otherwise', async () => {
  // 1. Reservation present: pickAdjacentPorts() supplies both numbers, both held with _reservePort.
  const lease = { port: 42100, nativePort: 42101 };
  const leaseCalls = [];
  const pairFromLease = await _reservePairVm({
    env: { CTM_TEST_SLOT_RESERVATION: 'fixture-descriptor' },
    requireImpl: (specifier) => {
      assert.match(specifier, /helpers\/server-fixture$/, 'the lease comes from the shared server fixture');
      return { pickAdjacentPorts: () => lease };
    },
    reservePort: async (port) => { leaseCalls.push(port); return { port, close: async () => {} }; },
  })();
  assert.deepEqual(leaseCalls, [lease.port, lease.nativePort], 'both halves of the lease are held with _reservePort');
  assert.equal(pairFromLease.port, lease.port);
  assert.equal(pairFromLease.memdaPort, lease.nativePort);

  // 2. No reservation: the OS-assigned listen(0) fallback, and the fixture module is never loaded.
  const ephemeralCalls = [];
  const requireSpecifiers = [];
  const pairFromEphemeral = await _reservePairVm({
    requireImpl: (specifier) => {
      requireSpecifiers.push(specifier);
      return { pickAdjacentPorts: () => { throw new Error('a lease was requested with no reservation in the process'); } };
    },
    reservePort: async (port) => { ephemeralCalls.push(port); return { port: port === 0 ? 45500 : port, close: async () => {} }; },
  })();
  assert.deepEqual(ephemeralCalls, [0, 45501], 'the OS assigns the first half; the second is its + 1');
  assert.deepEqual(requireSpecifiers, [], 'without a reservation the lease source is never consulted');
  assert.equal(pairFromEphemeral.port, 45500);
  assert.equal(pairFromEphemeral.memdaPort, 45501);

  // 3. The injectable seam decides the pair, whatever source the process would otherwise have had.
  const seamCalls = [];
  const pairFromSeam = await _reservePairVm({
    env: { CTM_TEST_SLOT_RESERVATION: 'ignored-when-the-seam-wins' },
    reservePort: async (port) => { seamCalls.push(port); return { port, close: async () => {} }; },
  })({ leasePair: async () => [42300, 42301] });
  assert.deepEqual(seamCalls, [42300, 42301], 'the seam numbers are the ones held');
  assert.equal(pairFromSeam.port, 42300);
  assert.equal(pairFromSeam.memdaPort, 42301);
  await pairFromSeam.closeAll();
});

// These are lifecycle tests, rather than export-level guard tests: load the
// real CommonJS helper into a VM and drive globalSetup/ensureFakeMemdaServer
// through their closure-bound spawn, reservation, health and cleanup paths.
// Every dependency is an inert model; no test process, listener, lsof or ps
// command is ever created outside the VM.
// A controlled post-close group-state defect: once the exact owned child's fixture close has landed, the
// group may still read live ('alive') or unresolvable ('unknown'). Both must keep cleanup false.
function _postCloseGroupState(closeState, child) {
  return child && child._fixtureClosed ? closeState : null;
}

// The fake Memda's start deadline is SERVER_START_TIMEOUT_MS (>= 15 000 ms, 60 000 ms by
// default) and the VM's health poll re-arms every 100 virtual ms -- so riding that deadline to its
// rejection costs 150-600 virtual turns. Tests that WANT the deadline (rather than an early exit)
// drive with this budget instead of settle()'s default, which is sized for a fast boot.
const VM_FAKE_START_DEADLINE_TURNS = 1500;

// Real pgrep prints nothing and exits 1 when no process matches. execFileSync surfaces that as a throw
// carrying `status`, so the VM reproduces the exact shape dev-server's _pgrepPids must read as "proved
// empty" rather than as a failed census.
function pgrepNoMatch() {
  return Object.assign(new Error('Command failed: pgrep'), { status: 1, stdout: '', stderr: '' });
}

function makeLifecycleVm({ failPortWrite = false, ctmExitsEarly = false, ctmCollisionPids = [], fakeCollisionPids = [], foreignFake = false, unknownBirthFake = false, groupLookupUnknown = false, groupLookupAlwaysUnknown = false, groupUnknownBeforeClose = false, groupStateAfterClose = null, groupStateSequence = null, groupsSurviveKill = false, delayedKillMs = 0, closeDelayMs = 0, omitClose = false, errorBeforeClose = false, spawnPids = [8101, 8102], nullBirthPids = [], onWrite = null, onBirth = null, onListenerLookup = null, onLsofCommand = null, lsofErrors = {}, pendingFetch = false, ambientEnv = {}, leaderExitAfterBirthLookup = null, leaderExitDropsGroup = true, pgrepFailure = null } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../tests/rendering/helpers/dev-server.js'), 'utf8');
  const events = [];
  const signals = [];
  const spawned = [];
  const files = new Map();
  const listeners = new Map();
  const groups = new Set();
  const births = new Map([[8101, 'fake-birth'], [8102, 'ctm-birth'], [9901, 'foreign-birth']]);
  // Per-pid processStart lookups, counted only when `leaderExitAfterBirthLookup` models a mid-cleanup
  // leader exit (see the processStart stub).
  const leaderLookups = new Map();
  for (const pid of spawnPids) if (!births.has(pid)) births.set(pid, `birth-${pid}`);
  for (const pid of nullBirthPids) births.delete(pid);
  const timers = [];
  const pendingFetches = [];
  // Every external process the harness asks for, in order: the lifecycle tests assert on WHICH commands
  // the harness reaches for (never a whole-table `ps -ax`), not merely on their results.
  const execCalls = [];
  let virtualNow = 0;
  let nextTimer = 1;
  let writeCount = 0;
  let nextEphemeral = 46000;
  // True for exactly the sample that is modelling an UNREADABLE group: kill(-pgid, 0) throws EPERM and the
  // group snapshot below fails too (dev-server's _processGroupMembershipSnapshot -> null). See the note
  // in fakeProcess.kill: an EPERM with a SUCCESSFUL, empty snapshot is 'absent', not 'unknown', so a
  // successful empty snapshot can no longer stand in for "the kernel told us nothing".
  let snapshotUnreadable = false;
  const fakeProcess = new EventEmitter();
  fakeProcess.pid = 7000;
  fakeProcess.execPath = '/pinned/node';
  fakeProcess.env = {
    PATH: '/bin',
    CTM_RENDER_PORT_FILE: '/vm-tmp/ports.json',
    CTM_RENDER_LOG_FILE: '/vm-tmp/render.log',
    ...ambientEnv,
  };
  fakeProcess.getuid = () => 501;
  fakeProcess.kill = (pid, signal) => {
    const group = Math.abs(Number(pid));
    if (signal === 0) {
      const scriptedState = groupStateSequence?.shift();
      const child = spawned.find(row => row.pid === group)?.child;
      // groupStateAfterClose models the *defect* the post-window revalidation exists to catch: the exact
      // owned child has closed, yet the group still reads live ('alive') or unresolvable ('unknown').
      // Either way the kernel never proved the group gone, so cleanup must stay false.
      const afterClose = _postCloseGroupState(groupStateAfterClose, child);
      // Every mode below means "the kernel could not be read
      // AT ALL", so the sample's `ps` snapshot fails as well as the signal-0 probe. An EPERM whose snapshot
      // succeeds is a measured terminating state and classifies 'absent', so modelling uncertainty as an
      // empty successful snapshot would leave the harness unable to produce an 'unknown' group state.
      snapshotUnreadable = Boolean(
        groupLookupUnknown || groupLookupAlwaysUnknown || scriptedState === 'unknown' || afterClose === 'unknown'
        || (groupUnknownBeforeClose && child && !child._fixtureClosed),
      );
      if (snapshotUnreadable) { const error = new Error('permission denied'); error.code = 'EPERM'; error.errno = 1; throw error; }
      if (scriptedState === 'absent') groups.delete(group);
      if (afterClose === 'alive') groups.add(group);
      if (!groups.has(group)) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; }
      return true;
    }
    signals.push({ pid, signal });
    if (pid < 0 && !groupsSurviveKill) {
      const removeGroup = () => {
        groups.delete(group);
        births.delete(group);
        for (const [port, owner] of listeners) if (Number(owner) === group) listeners.delete(port);
        const child = spawned.find(row => row.pid === group)?.child;
        if (child) {
          child.emit('exit', 0, signal);
          if (errorBeforeClose) child.emit('error', new Error('controlled child error before close'));
          if (!omitClose) {
            const close = () => { child._fixtureClosed = true; events.push(`child-close:${group}`); child.emit('close', 0, signal); };
            if (closeDelayMs) timers.push({ id: nextTimer++, due: virtualNow + closeDelayMs, active: true, callback: close });
            else close();
          }
        }
      };
      if (delayedKillMs) timers.push({ id: nextTimer++, due: virtualNow + delayedKillMs, active: true, callback: removeGroup });
      else removeGroup();
    }
    return true;
  };
  fakeProcess.exit = () => {};

  const fakeFs = {
    existsSync: () => true,
    mkdirSync: (dir) => events.push(`prepare:${dir}`),
    rmSync: (dir) => events.push(`remove:${dir}`),
    copyFileSync: () => {},
    chmodSync: () => {},
    writeFileSync: (file, value) => {
      writeCount++;
      events.push(`write:${path.basename(file)}`);
      onWrite?.({ file, value, writeCount, fakeProcess });
      if (failPortWrite && writeCount === 1) throw new Error('injected port-file persistence failure');
      files.set(file, String(value));
    },
    readFileSync: (file) => {
      if (file.endsWith('dev-server.js')) return source;
      if (!files.has(file)) throw new Error(`ENOENT: ${file}`);
      return files.get(file);
    },
    unlinkSync: (file) => { events.push(`unlink:${file}`); files.delete(file); },
    createWriteStream: () => ({ write() {}, end() {} }),
    openSync: () => 1,
    closeSync: () => {},
    statSync: () => ({ size: 0 }),
    readSync: () => 0,
  };

  // Ports whose socket the kernel has not released yet (B10): a dying listener's own connections /
  // TIME_WAIT keep the number unbindable for a moment with NOTHING listening on it. Modelled as a
  // probe budget: the next N bind probes fail with EADDRINUSE, then the port is genuinely bindable.
  // This is the one busy-port shape lsof cannot witness, and it is not a foreign listener.
  const unbindableProbes = new Map();
  class Reservation extends EventEmitter {
    constructor() { super(); this.closed = false; this.port = null; }
    unref() {}
    listen(port, host, callback) {
      // Port 0 takes the next VM-assigned ephemeral number. An EXPLICIT bind (a pair's second port, or a
      // re-held restart port) must also move the allocator past that number, or the next port-0 bind would
      // hand out a port this pair already holds and two pairs could collide.
      const requested = Number(port);
      if (requested) nextEphemeral = Math.max(nextEphemeral, requested + 1);
      this.port = requested || nextEphemeral++;
      events.push(`reserve:${this.port}`);
      const held = unbindableProbes.get(this.port) || 0;
      if (held > 0) {
        unbindableProbes.set(this.port, held - 1);
        events.push(`unbindable:${this.port}`);
        queueMicrotask(() => this.emit('error', Object.assign(new Error(`fixture: port ${this.port} not released yet`), { code: 'EADDRINUSE' })));
        return;
      }
      callback();
    }
    address() { return { port: this.port }; }
    close(callback) {
      if (!this.closed) events.push(`close:${this.port}`);
      this.closed = true;
      callback();
    }
  }
  const fakeNet = { createServer: () => new Reservation() };
  const childProcess = {
    spawn(command, args, options) {
      const isFake = args.some((arg) => String(arg).includes('fake-memda-server.js'));
      const pid = spawnPids[spawned.length];
      const child = new EventEmitter();
      child.on('error', () => events.push(`child-error:${pid}`));
      child.pid = pid;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killed = false;
      spawned.push({ pid, kind: isFake ? 'fake' : 'ctm', options, child });
      events.push(`spawn:${isFake ? 'fake' : 'ctm'}`);
      groups.add(pid);
      listeners.set(Number(isFake ? options.env.MEMDA_PORT : options.env.CTM_PORT), String(pid));
      if (!isFake && ctmExitsEarly) {
        timers.push({ id: nextTimer++, due: 1, active: true, callback: () => child.emit('exit', 19) });
      }
      // A CTM child killed by a real port collision: it writes the EADDRINUSE line the harness's
      // _tagPortCollision recognizes onto its stderr, then exits. Used to drive ONE tagged
      // render-port collision through a fresh-policy restart so a retry can be observed.
      // A fake Memda whose own listen lost the reserve->bind race: Node's unhandled-error crash text.
      if (isFake && fakeCollisionPids.includes(pid)) {
        timers.push({ id: nextTimer++, due: 1, active: true, callback: () => {
          child.stderr.emit('data', `Error: listen EADDRINUSE: address already in use 127.0.0.1:${options.env.MEMDA_PORT}\n`);
          child.emit('exit', 1);
        } });
      }
      if (!isFake && ctmCollisionPids.includes(pid)) {
        timers.push({ id: nextTimer++, due: 1, active: true, callback: () => {
          child.stderr.emit('data', `[FATAL] primary listener 127.0.0.1:${options.env.CTM_PORT}: EADDRINUSE after 5 attempts\n`);
          child.emit('exit', 1);
        } });
      }
      return child;
    },
    spawnSync(command, args) {
      const port = Number(args.at(-1));
      return { status: listeners.has(port) ? 1 : 0 };
    },
    execFileSync(command, args) {
      execCalls.push({ command, args: [...args] });
      if (command === 'lsof' || command === '/usr/sbin/lsof' || command === '/usr/bin/lsof') {
        onLsofCommand?.(command);
        if (lsofErrors[command]) {
          const error = new Error('controlled lsof failure');
          error.code = lsofErrors[command];
          throw error;
        }
        const port = Number(String(args.find((arg) => String(arg).startsWith('-iTCP:'))).slice(6));
        onListenerLookup?.(port);
        return listeners.has(port) ? `${listeners.get(port)}\n` : '';
      }
      if (command === 'pgrep') {
        // A census that FAILED (a missing pgrep, or any non-1 exit) is not an empty census: the two must
        // stay distinguishable, because an empty member list is what classifies a group as absent.
        if (pgrepFailure) {
          throw Object.assign(new Error(`VM: pgrep failed (${pgrepFailure})`), { code: pgrepFailure, status: pgrepFailure === 'ENOENT' ? undefined : 2 });
        }
        // `pgrep -g <pgid>` (dev-server's _processGroupMembershipSnapshot): the VM models every spawned
        // process as its own group leader, so a live group's only member is the group id itself. A group
        // the VM does not hold matches nothing -- real pgrep exits 1 with empty stdout for that, which is
        // the "proved empty" answer, not a census failure.
        const groupFlag = args.indexOf('-g');
        if (groupFlag !== -1) {
          const pgid = Number(args[groupFlag + 1]);
          if (![...groups, ...spawned.map((row) => row.pid)].includes(pgid)) throw pgrepNoMatch();
          return `${pgid}\n`;
        }
        // `pgrep -P 1 -U <uid> -f <marker>` (the orphan reaper): the VM has no orphaned helper.
        throw pgrepNoMatch();
      }
      if (command === 'ps') {
        // A whole-table ps is the defect this VM exists to catch: on a host with one process stuck
        // in a transient kernel state the run wedges in globalSetup for as long as the read blocks,
        // so no lifecycle path may issue one.
        if (String(args[0]).startsWith('-ax')) {
          throw Object.assign(new Error('VM: full-table ps read refused'), { code: 'EVMSTUCKPS' });
        }
        const pidFlag = args.indexOf('-p');
        if (pidFlag !== -1) {
          const pids = String(args[pidFlag + 1]).split(',').map(Number);
          // Two per-pid reads share this branch and are told apart by the requested fields:
          // `-o pid=,pgid=,uid=,stat=` is the group-membership read, `-o ppid=` / `-o command=` are
          // per-process identity reads.
          if (String(args[1]).includes('stat=')) {
            return pids.filter((pid) => [...groups, ...spawned.map((row) => row.pid)].includes(pid))
              .map((pid) => `${pid} ${pid} ${fakeProcess.getuid()} S`).join('\n');
          }
          // `ps -o ppid= -p <pid>` (dev-server's _ppidOf): the VM models parentage by OWNERSHIP -- every
          // process it spawned is a live child of this VM worker (fakeProcess.pid), and nothing else
          // exists. The pair-ownership probe therefore reports the VM worker for a spawned child and
          // nothing for any other pid, which is what _fakeIsOwned needs to keep an owned spare adoptable
          // while a foreign parent can still be injected via the _ppidOf stub.
          return pids.filter((pid) => spawned.some((row) => row.pid === pid))
            .map(() => `${fakeProcess.pid}`).join('\n');
        }
        // The GROUP snapshot (`ps -axo pid=,pgid=,uid=,stat=`, dev-server's _processGroupMembershipSnapshot):
        // for the sample that models an unreadable group this FAILS (the reader maps a throw to null), which
        // is the only faithful way to say "no evidence" -- an empty successful snapshot is evidence
        // that nothing in the group is signalable, and therefore 'absent'.
        if (snapshotUnreadable) throw new Error('controlled ps failure');
        return '';
      }
      throw new Error(`unexpected command ${command}`);
    },
  };
  const fakeSetTimeout = (callback, ms) => {
    const timer = { id: nextTimer++, due: virtualNow + (Number(ms) || 0), active: true, callback };
    timers.push(timer);
    return timer.id;
  };
  const fakeClearTimeout = (id) => {
    const timer = timers.find((candidate) => candidate.id === id);
    if (timer) timer.active = false;
  };
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    __dirname: path.join(__dirname, '../tests/rendering/helpers'),
    __filename: path.join(__dirname, '../tests/rendering/helpers/dev-server.js'),
    require: require('../tests/helpers/render-dev-server-module-ids').withCanonicalLayout((name) => {
      if (name === 'child_process') return childProcess;
      if (name === 'fs') return fakeFs;
      if (name === 'net') return fakeNet;
      if (name === 'os') return { tmpdir: () => '/vm-tmp' };
      if (name === 'path') return path;
      if (name === './fixture-color-env') return { _normalizeFixtureColorEnv: devServer._normalizeFixtureColorEnv };
      if (name === './render-claude-fixture') return require('../tests/rendering/helpers/render-claude-fixture.js');
      // ./render-claude-fixture is pure path math, so the real helper binds. The sandbox CLI env
      // builder is a passthrough — the VM never needs the PATH rebuild, and the real builder needs
      // os.homedir(), which this VM's `os` stub lacks; _renderEnv gets its own base env unchanged.
      if (name === '../../../../shared/sandbox-cli-env' || name === '@memda/shared/sandbox-cli-env') return { buildSandboxCliEnv: ({ baseEnv = {} } = {}) => ({ ...baseEnv }) };
      if (name === '../../helpers/reap-stuck-spawn-helpers') return { reapStuckSpawnHelpers: () => [] };
      // The orphan-helper reaper scans one `pgrep -P` per orphan parent; the VM models the
      // pre-subreaper host (only pid 1 adopts orphans) so its spawn/lifecycle samples stay host-free.
      if (name === '../../../../shared/orphan-parents' || name === '@memda/shared/orphan-parents') return { orphanParentPids: () => new Set([1]) };
      if (name === '../../../../bin/test-broker-context' || name === '../../../../../tools/test-broker-context') return { processStart: createVmProcessStart({
        onBirth, spawned, leaderExitAfterBirthLookup, leaderLookups, births, groups, leaderExitDropsGroup,
      }) };
      throw new Error(`unexpected require(${name})`);
    }),
    process: fakeProcess,
    console: {
      log: (message) => events.push(`log:${message}`),
      warn: (message) => events.push(`warn:${message}`),
      error: (message) => events.push(`error:${message}`),
    },
    Buffer,
    Date: class Clock extends Date { static now() { return virtualNow; } },
    AbortController,
    // _probeHealth (the spare's /api/health probe) aborts through AbortSignal.timeout(2000). The VM's
    // fetch answers from the listener table in the same tick, so the deadline is never a synchronization
    // primitive here: an inert signal keeps the VM free of host timers (the real global would schedule an
    // unref'd 2 s timer per probe) while satisfying the one property the harness uses -- the call returns.
    AbortSignal: { timeout: () => ({ aborted: false, reason: undefined }) },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    fetch: async (url, options) => {
      const port = Number(new URL(url).port);
      const pid = listeners.get(port);
      events.push(`health:${port}:${pid || 'none'}`);
      if (pendingFetch) return new Promise((resolve, reject) => pendingFetches.push({ url, options, resolve, reject }));
      return { ok: Boolean(pid) && !harnessHealthFailures.has(Number(pid)) };
    },
    URL,
  };
  vm.runInNewContext(source, sandbox, { filename: 'dev-server.js' });
  if (foreignFake) {
    files.set('/vm-tmp/ports.json', JSON.stringify({ port: 46000, memdaPort: 46001, dataDir: module.exports.DATA_DIR, server: null, fakeMemda: { pid: 8101, start: 'fake-birth', pgid: 8101 } }));
    listeners.set(46001, '9901');
  }
  if (unknownBirthFake) {
    births.delete(8101);
    files.set('/vm-tmp/ports.json', JSON.stringify({ port: 46000, memdaPort: 46001, dataDir: module.exports.DATA_DIR, server: null, fakeMemda: { pid: 8101, start: null, pgid: 8101 } }));
    listeners.set(46001, '8101');
  }
  // `maxTurns` bounds the VIRTUAL clock, not the wall clock: each turn fires one due timer, and the
  // health poll re-arms itself every 100 virtual ms. 200 turns is 20 virtual seconds, which outlasted
  // every deadline before this change (the fake's was 10 s). A fake START deadline is now the CTM child's
  // SERVER_START_TIMEOUT_MS minimum -- 15 s, i.e. >= 150 polls, and 60 s by default -- so the tests
  // that intentionally ride a fake start timeout to its deadline pass an explicit budget above it.
  async function settle(promise, maxTurns = 200) {
    let settled = false;
    let failure;
    promise.then(() => { settled = true; }, (error) => { settled = true; failure = error; });
    for (let turns = 0; !settled && turns < maxTurns; turns++) {
      await Promise.resolve();
      const due = timers.filter((timer) => timer.active).sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (!due) continue;
      due.active = false;
      virtualNow = due.due;
      due.callback();
    }
    await Promise.resolve();
    if (!settled) throw new Error('VM lifecycle promise did not settle');
    if (failure) throw failure;
  }
  const harnessHealthFailures = new Set();
  const runNextTimer = async () => {
    const due = timers.filter((timer) => timer.active).sort((a, b) => a.due - b.due || a.id - b.id)[0];
    if (!due) return false;
    due.active = false;
    virtualNow = due.due;
    due.callback();
    await Promise.resolve();
    return true;
  };
  const nextDue = () => {
    const due = timers.filter((timer) => timer.active).sort((a, b) => a.due - b.due || a.id - b.id)[0];
    return due ? due.due : null;
  };
  // Arm the "owned leader already exited before cleanup, its stdio close still pending" scenario at a
  // caller-chosen virtual moment -- never at spawn time, because settle() advances timers during
  // globalSetup's health poll and an early 'exit' would abort the boot ("Server exited early"). Removes
  // the recorded group/birth at arm time (so no terminating signal can be authorized) and schedules the
  // fixture child's real close at virtualNow + delayMs; the VM clock advances it only when the caller
  // drives the due timers.
  const armAlreadyExiting = ({ delayMs = 20000, pids = null } = {}) => {
    const due = virtualNow + delayMs;
    for (const { pid, child } of spawned) {
      if (pids && !pids.includes(pid)) continue;
      if (child._fixtureClosed || child._closeScheduled) continue;
      groups.delete(pid);
      births.delete(pid);
      child._closeScheduled = true;
      timers.push({ id: nextTimer++, due, active: true, callback: () => {
        child._fixtureClosed = true;
        events.push(`child-close:${pid}`);
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      } });
    }
    return due;
  };
  return {
    api: module.exports, events, signals, spawned, files, listeners, births, groups, settle,
    fs: fakeFs,
    execCalls,
    nextDue,
    armAlreadyExiting,
    unbindableProbes,
    activeTimerCount: () => timers.filter((timer) => timer.active).length,
    healthFailures: harnessHealthFailures,
    vmProcess: fakeProcess,
    pendingFetches,
    runNextTimer,
    now: () => virtualNow,
  };
}

// Drive a VM lifecycle call and hand back the value its promise resolved to (harness.settle only
// reports that the promise settled). A rejection is rethrown after the virtual clock has drained.
async function vmRun(harness, promise) {
  let value;
  let failure;
  await harness.settle(promise.then((result) => { value = result; }, (error) => { failure = error; }));
  if (failure) throw failure;
  return value;
}

// Advance the VM's virtual clock and microtask queue (bounded, never a wall-clock wait) until
// `predicate()` holds. Each turn yields the microtasks a settled harness promise scheduled and then
// runs the earliest due virtual timer.
async function vmWaitFor(harness, predicate, what, maxTurns = 400) {
  for (let turn = 0; turn < maxTurns; turn++) {
    if (predicate()) return;
    await harness.settle(Promise.resolve());
    if (predicate()) return;
    await harness.runNextTimer();
  }
  assert.fail(`VM wait timed out waiting for ${what}`);
}

// A render run can hang in globalSetup/teardown when the harness asks the kernel a
// whole-table question with a synchronous `ps -ax` read, and one process stuck in a transient kernel
// state blocks that read indefinitely (`ps -axo pid=,pgid=,uid=,stat=` never returns, while
// `pgrep` and per-pid `ps -o ... -p <pid>` answer instantly). The VM refuses the
// whole-table form outright (see its ps stub), so these tests fail on the old implementation and prove the
// new one asks ONLY about its own process group.
function psExecCalls(harness) {
  return harness.execCalls.filter((call) => call.command === 'ps');
}

test('VM the group-membership snapshot asks pgrep for ONE group and reads each member per pid (B11)', async () => {
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());

  const before = harness.execCalls.length;
  const members = harness.api._processGroupMembershipSnapshot(8102);
  // Restated in the host realm (Array.from): the VM's own objects and arrays come from another context,
  // so their prototypes differ even when every value matches.
  assert.deepEqual(Array.from(members, (m) => ({ pid: m.pid, pgid: m.pgid, uid: m.uid, stat: m.stat })),
    [{ pid: 8102, pgid: 8102, uid: harness.vmProcess.getuid(), stat: 'S' }],
    'the group question is answered from the group itself');
  assert.deepEqual(
    harness.execCalls.slice(before).map((call) => [call.command, ...call.args]),
    [['pgrep', '-g', '8102'], ['ps', '-o', 'pid=,pgid=,uid=,stat=', '-p', '8102']],
    'one pgrep for the group, then one ps per member -- never a whole-table scan',
  );

  // A group the host does not have at all: pgrep exits 1 with no output, which is a PROVED-empty answer
  // (real pgrep's "nothing matched") and needs no ps read at all.
  const beforeEmpty = harness.execCalls.length;
  assert.deepEqual(Array.from(harness.api._processGroupMembershipSnapshot(9999)), []);
  assert.deepEqual(harness.execCalls.slice(beforeEmpty).map((call) => [call.command, ...call.args]),
    [['pgrep', '-g', '9999']], 'an empty group is proved without reading any process row');

  assert.deepEqual(
    psExecCalls(harness).filter((call) => String(call.args[0]).startsWith('-ax')), [],
    'no lifecycle read may be a whole-table ps',
  );
});

test('VM a whole-table ps that never returns cannot reach any lifecycle path: setup, teardown and restart all classify without it (B11)', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202] });
  await harness.settle(harness.api.globalSetup());
  await harness.settle(harness.api.restartServer());
  await harness.settle(harness.api.globalTeardown());
  assert.deepEqual(psExecCalls(harness).filter((call) => String(call.args[0]).startsWith('-ax')), [],
    'a stuck -ax ps on the host must not be on the boot, restart or teardown path');
  assert.ok(harness.execCalls.some((call) => call.command === 'pgrep'), 'group/process questions go to the scoped enumerator');
});

test('VM a failed pgrep census stays unknown instead of reading as an empty (absent) group (B11)', async () => {
  const harness = makeLifecycleVm({ pgrepFailure: 'ENOENT' });
  await harness.settle(harness.api.globalSetup());
  assert.equal(harness.api._processGroupMembershipSnapshot(8101), null,
    'a census that FAILED is not a group with no members: null is "unknown", [] is "nothing is left to signal"');
});

// The VM's own lease ledger, read off its event stream: every `reserve:<port>` opens one socket and
// every `close:<port>` closes exactly one, so an unmatched reserve is a port genuinely HELD at that
// point in the stream. This is what "the pair is held across the callback" can be asserted against
// (a bare `reserve:` event also appears for the harness's own bind probes, which are closed at once).
function vmHeldLeases(events) {
  const held = new Map();
  for (const event of events) {
    const match = /^(reserve|close):(\d+)$/.exec(event);
    if (!match) continue;
    const count = (held.get(match[2]) || 0) + (match[1] === 'reserve' ? 1 : -1);
    if (count === 0) held.delete(match[2]); else held.set(match[2], count);
  }
  return [...held.keys()].map(Number).sort((a, b) => a - b);
}

/**
 * Focused in-process VM for the synthetic model-evidence fixture mode.
 *
 * The fixture is a plain script, so it is executed in a new context with REAL fs/path/crypto bound to
 * a throwaway temp directory and a RECORDING `child_process` stub. That is enough to observe
 * the bounded protocol contract -- control-file precedence, the retained acknowledgement frame,
 * evidence ordering and fragmented-input retention -- without spawning a real provider or bridge.
 * The fixture's own refusal path writes to fd 1, so `writeSync` is captured instead of polluting the
 * runner's stdout.
 *
 * `now` (optional) is a DETERMINISTIC CLOCK: when it is supplied the VM's `Date` reads it, so a case
 * can move time forward without sleeping, and with no callback the VM keeps the real `Date`.
 */
function makeModelEvidenceFixtureVm({ controlFiles = {}, env = {}, cliArgs = [], agent = 'claude', bridgeExitCode = 0, now = null } = {}) {
  // The fixture is a CommonJS EXECUTABLE: Node wraps it in a function, which is exactly what makes its
  // top-level `return` early-exits (the alt-transcript and model-evidence mode guards) legal. A bare
  // `vm.runInNewContext(source)` compiles the source as a PROGRAM, where those returns are a
  // SyntaxError, so reproduce the CJS wrapper (and drop the shebang, which is only a comment at byte 0)
  // instead of contorting the fixture into program syntax.
  const source = fs.readFileSync(path.join(__dirname, '../tests/fixtures/resume-agents/claude'), 'utf8')
    .replace(/^#![^\n]*\n/, '');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fixture-vm-'));
  const controlDir = path.join(root, 'controls');
  const receiptDir = path.join(root, 'receipts');
  const home = path.join(root, 'home');
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(controlDir, { recursive: true });
  fs.mkdirSync(receiptDir, { recursive: true });
  fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  for (const [name, body] of Object.entries(controlFiles)) {
    fs.writeFileSync(path.join(controlDir, name), JSON.stringify(body));
  }
  const out = [];
  const spawns = [];
  const stdin = new EventEmitter();
  stdin.setEncoding = () => {};
  stdin.resume = () => {};
  stdin.isTTY = false;
  let exitCode = null;
  const vmProcess = {
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      CODEX_HOME: path.join(home, '.codex'),
      CTM_SESSION_ID: '11111111-2222-4333-8444-555555555555',
      CTM_MODEL_PROCESS_GENERATION: '7',
      CTM_PORT: '54321',
      CTM_FAKE_MODEL_EVIDENCE: '1',
      CTM_FAKE_MODEL_RECEIPT_DIR: receiptDir,
      CTM_FAKE_MODEL_CONTROL_DIR: controlDir,
      // The fixture appends 'packages/ctm/lib...', so this is the REPO root, one level above
      // the project directory that holds this test file.
      CTM_FAKE_MODEL_SOURCE_ROOT: path.resolve(__dirname, '..', '..', '..'),
      ...env,
    },
    argv: [process.execPath, path.join(binDir, agent), ...cliArgs],
    pid: 4242,
    execPath: process.execPath,
    cwd: () => root,
    stdout: { write: (text) => { out.push(String(text)); return true; } },
    stdin,
    exit: (code) => { exitCode = code; },
    on: () => {},
  };
  const realFs = require('node:fs');
  const fsStub = Object.create(realFs);
  fsStub.writeSync = (fd, text) => {
    if (fd === 1) { out.push(String(text)); return Buffer.byteLength(String(text)); }
    return realFs.writeSync(fd, text);
  };
  const childProcessStub = {
    spawn(command, args, options) {
      const child = new EventEmitter();
      child.pid = 5000 + spawns.length;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      const record = { command, args, options, child, stdinPayload: null };
      child.stdin = { end: (payload) => { record.stdinPayload = String(payload); } };
      spawns.push(record);
      // The fixture registers its `close` listener and calls `stdin.end(...)` AFTER spawn() returns,
      // so the close must be emitted on a later microtask -- never synchronously inside spawn() --
      // or the fixture would never observe it.
      Promise.resolve().then(() => child.emit('close', bridgeExitCode, null));
      return child;
    },
  };
  // Dynamic-require ratchet: bind the fixture's two real helper modules by literal relative
  // specifier instead of forwarding a computed `require(name)` (see the sandbox require below).
  const realResumeCwd = require('../lib/resume-cwd.js');
  const realRecipeMetadata = require('../lib/model-execution-recipe-metadata.js');
  // A deterministic clock, created ONLY when the caller injects one. An explicit-argument construction
  // (`new Date(ms)`, which the fixture's own `iso()` helper uses) still produces exactly that instant,
  // while `Date.now()` -- and a bare `new Date()` -- read the injected clock. Static members
  // (`Date.parse`, `Date.UTC`) are inherited from the real `Date` unchanged, and with no `now` callback
  // no class is created at all, so the VM keeps its own real `Date`.
  const vmDate = now ? class extends Date {
    constructor(...args) { super(...(args.length === 0 ? [now()] : args)); }
    static now() { return now(); }
  } : null;
  const sandbox = {
    module: { exports: {} },
    exports: {},
    __dirname: __dirname,
    __filename: path.join(__dirname, '../tests/fixtures/resume-agents/claude'),
    require(name) {
      if (name === 'node:fs' || name === 'fs') return fsStub;
      if (name === 'node:path' || name === 'path') return path;
      if (name === 'node:crypto' || name === 'crypto') return crypto;
      if (name === 'node:child_process' || name === 'child_process') return childProcessStub;
      // The fixture reaches the selected checkout's real encoder / recipe reader through an explicit
      // absolute path; both are pure helpers, so the real module is the honest thing to bind.
      //
      // Literalized for the dynamic-require ratchet (tools/dynamic-require-lint.js): the two real
      // modules are resolved ONCE by their literal relative specifiers and selected by the fixture's
      // absolute-path suffix. Same modules, same node module-cache entries (`require('../lib/...')`
      // resolves to the very file the fixture's absolute path names), so behaviour is identical to
      // the previous `require(name)`.
      if (/resume-cwd\.js$|model-execution-recipe-metadata\.js$/.test(name)) {
        return name.endsWith('resume-cwd.js') ? realResumeCwd : realRecipeMetadata;
      }
      throw new Error(`fixture VM: unexpected require(${name})`);
    },
    process: vmProcess,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    Buffer,
    URL,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    setImmediate: () => 0,
    ...(vmDate ? { Date: vmDate } : {}),
  };
  // `exports`/`require`/`module`/`__filename`/`__dirname` are the CommonJS wrapper parameters, so the
  // sandbox's bindings are passed explicitly; every other global (process, console, Buffer, timers) is
  // already bound on the context.
  const runFixture = vm.runInNewContext(
    `(function (exports, require, module, __filename, __dirname) {\n${source}\n})`,
    sandbox,
    { filename: 'model-evidence-fixture.js' },
  );
  runFixture(sandbox.exports, sandbox.require, sandbox.module, sandbox.__filename, sandbox.__dirname);
  const stdout = () => out.join('');
  const flush = async (turns = 12) => { for (let i = 0; i < turns; i += 1) await Promise.resolve(); };
  const receiptPath = (marker) => path.join(receiptDir,
    `${marker}.gen${vmProcess.env.CTM_MODEL_PROCESS_GENERATION}.pid${vmProcess.pid}.json`);
  const readReceipt = (marker) => JSON.parse(fs.readFileSync(receiptPath(marker), 'utf8'));
  const send = (text) => { stdin.emit('data', text); return flush(); };
  return { root, out, stdout, spawns, vmProcess, exitCode: () => exitCode, receiptPath, readReceipt, send, flush, controlDir, receiptDir };
}

// A spare booted for exactly `seq` whose pair is recorded and healthy (the VM equivalent of the
// real harness's pollUntil predicate).
function vmHealthySpareFor(harness, seq) {
  const spare = harness.api.getServerInfo().spare;
  return Boolean(spare && spare.fileSeq === seq && spare.healthyAt && spare.server && spare.fakeMemda);
}

test('VM render environment pins the actual gateway consumer to its owned fake port without caller credentials', async () => {
  const ambientEnv = { MEMDA_MCP_GATEWAY_PORT: '3458', MEMDA_MCP_GATEWAY_TOKEN: 'SYNTHETIC_NOT_A_CREDENTIAL' };
  const harness = makeLifecycleVm({ ambientEnv });
  await harness.settle(harness.api.globalSetup());
  try {
    const ownership = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
    const childEnv = harness.spawned.find(row => row.kind === 'ctm').options.env;
    const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
    const code = ['_mcpGatewayPort', '_mcpGatewayZeroedStatus', 'fetchMcpGatewayLedgerStatus']
      .map(name => extractFunctionSource(serverSource, name).text).join('\n');
    const requests = [];
    let drained = false;
    const consumer = vm.runInNewContext(`${code}\n({ port: _mcpGatewayPort, fetch: fetchMcpGatewayLedgerStatus })`, {
      process: { env: childEnv }, Buffer,
      http: { get(options, callback) {
        requests.push(options);
        const response = new EventEmitter();
        response.statusCode = 404;
        response.resume = () => { drained = true; };
        callback(response);
        const request = new EventEmitter();
        request.destroy = () => {};
        return request;
      } },
    });
    const status = await consumer.fetch();
    assert.equal(requests.length, 1, 'only the inert HTTP leaf handles the actual production consumer');
    assert.equal(requests[0].host, '127.0.0.1');
    assert.equal(requests[0].path, '/_status');
    assert.equal(requests[0].port, ownership.memdaPort, 'effective request must not fall back to live port 3458');
    assert.deepEqual(Object.keys(requests[0].headers), [], 'no caller authorization token reaches the fake gateway');
    assert.equal(childEnv.MEMDA_MCP_GATEWAY_PORT, String(ownership.memdaPort));
    assert.equal(childEnv.MEMDA_MCP_GATEWAY_TOKEN, '');
    assert.equal(consumer.port(), ownership.memdaPort);
    assert.equal(status.reachable, false, 'fake 404 is unreachable, never a gateway qualification PASS');
    assert.equal(status.totalRssBytes, 0);
    assert.equal(status.warmChildren, 0);
    assert.equal(drained, true);
    assert.equal(harness.vmProcess.env.MEMDA_MCP_GATEWAY_PORT, ambientEnv.MEMDA_MCP_GATEWAY_PORT);
    assert.equal(harness.vmProcess.env.MEMDA_MCP_GATEWAY_TOKEN, ambientEnv.MEMDA_MCP_GATEWAY_TOKEN);
    assert.deepEqual(ambientEnv, { MEMDA_MCP_GATEWAY_PORT: '3458', MEMDA_MCP_GATEWAY_TOKEN: 'SYNTHETIC_NOT_A_CREDENTIAL' });
  } finally {
    await harness.settle(harness.api.globalTeardown());
  }
});

test('VM globalSetup keeps CTM reserved through fake health, then releases each reservation immediately before its own spawn', async () => {
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());
  const fakePort = 46001;
  const ctmPort = 46000;
  const fakeHealth = harness.events.indexOf(`health:${fakePort}:8101`);
  const fakeSpawn = harness.events.indexOf('spawn:fake');
  const ctmSpawn = harness.events.indexOf('spawn:ctm');
  const fakeRelease = harness.events.indexOf(`close:${fakePort}`);
  const ctmRelease = harness.events.indexOf(`close:${ctmPort}`);
  assert.ok(fakeRelease < fakeSpawn, 'fake reservation must release before fake bind/spawn');
  assert.ok(fakeSpawn < fakeHealth, 'fake must reach health while the CTM reservation remains held');
  assert.ok(fakeHealth < ctmRelease, 'CTM reservation must remain held until fake is healthy');
  assert.ok(ctmRelease < ctmSpawn, 'CTM reservation must release immediately before CTM spawn');
  assert.deepEqual(harness.signals, [], 'successful startup must not signal any process');
});

test('VM globalSetup retries on a new pair when the fake Memda child itself dies of EADDRINUSE', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8201, 8202], fakeCollisionPids: [8101] });
  await harness.settle(harness.api.globalSetup());
  try {
    assert.deepEqual(harness.spawned.map(({ pid, kind }) => `${kind}:${pid}`), ['fake:8101', 'fake:8201', 'ctm:8202'],
      'the collided fake is not a hard failure: the loop takes a new pair');
    assert.deepEqual(harness.signals.filter(({ pid }) => pid === -8101), [{ pid: -8101, signal: 'SIGTERM' }], 'the collided attempt is cleaned');
    const record = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
    assert.equal(record.fakeMemda.pid, 8201);
    assert.equal(record.server.pid, 8202);
  } finally {
    await harness.settle(harness.api.globalTeardown());
  }
});

test('VM globalSetup retries on a new pair when the CTM child FATALs on EADDRINUSE', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202], ctmCollisionPids: [8102] });
  await harness.settle(harness.api.globalSetup());
  try {
    assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102, 8201, 8202], 'the collided CTM attempt is retried on a new pair');
    assert.equal(JSON.parse(harness.files.get('/vm-tmp/ports.json')).server.pid, 8202);
  } finally {
    await harness.settle(harness.api.globalTeardown());
  }
});

test('VM globalSetup cleans its captured fake and both reservations when fake port-file persistence fails', async () => {
  const harness = makeLifecycleVm({ failPortWrite: true });
  await assert.rejects(() => harness.settle(harness.api.globalSetup()), /injected port-file persistence failure/);
  assert.deepEqual(harness.spawned.map(({ kind }) => kind), ['fake'], 'failure occurs after fake spawn and before CTM spawn');
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }], 'only the captured fake process group is cleaned');
  assert.ok(harness.events.includes('close:46000'));
  assert.ok(harness.events.includes('close:46001'));
  assert.equal(harness.signals.some(({ pid }) => Math.abs(pid) === 9901), false, 'a foreign PID is never signaled');
});

test('VM globalSetup cleans both owned children and both reservations when CTM exits before health', async () => {
  const harness = makeLifecycleVm({ ctmExitsEarly: true });
  await assert.rejects(() => harness.settle(harness.api.globalSetup()), /Server exited early with code 19/);
  assert.deepEqual(harness.spawned.map(({ kind }) => kind), ['fake', 'ctm']);
  assert.deepEqual(harness.signals, [
    { pid: -8101, signal: 'SIGTERM' },
    { pid: -8102, signal: 'SIGTERM' },
  ]);
  assert.ok(harness.events.includes('close:46000'));
  assert.ok(harness.events.includes('close:46001'));
  assert.equal(harness.activeTimerCount(), 0, 'health deadline and polling callbacks are cancelled after rejection');
});

test('VM ensureFakeMemdaServer refuses a foreign occupied listener without any terminating signal', async () => {
  const harness = makeLifecycleVm({ foreignFake: true });
  await assert.rejects(() => harness.settle(harness.api.ensureFakeMemdaServer()), /occupied by an unverified listener/);
  assert.deepEqual(harness.signals, []);
  assert.deepEqual(harness.spawned, []);
});

// B10: the recorded pid is the listener, but its persisted birth can never verify. That is OUR OWN
// record -- not a foreign listener -- so it is no longer refused up front: the owned-process cleanup
// runs (which refuses to signal a birth it cannot verify: `signals` stays empty), the port is waited
// for, and the refusal is the honest "still in use" one. What must never change is that this state
// neither signals nor spawns: it can never be laundered into a fake on a port we cannot prove ours.
test('VM ensureFakeMemdaServer never signals or spawns when the recorded pid holds the port with an unverifiable birth', async () => {
  const harness = makeLifecycleVm({ unknownBirthFake: true });
  // The port-free wait is the harness's 60 s startup budget polled every 200 ms (dev-server.js
  // _waitForPortFree), so the VM needs more than its default 200 timer turns to reach the refusal.
  await assert.rejects(() => harness.settle(harness.api.ensureFakeMemdaServer(), 1000), /is still in use after stop/);
  assert.deepEqual(harness.signals, [], 'no terminating signal without a verified birth');
  assert.deepEqual(harness.spawned, []);
  assert.ok(harness.now() >= 60_000, 'the whole port-free window elapsed before the refusal (the wait is not a bare re-throw)');
});

// B10 red case, VM-modelled: the test killed the recorded fake microseconds earlier. Under load its
// LISTEN socket is already gone while the kernel still refuses to rebind that number (its own dying
// connections / TIME_WAIT), so `_isPortFree` is false with NO listener behind it. The port is OURS, not
// a foreign listener: the respawn must run the owned cleanup, wait for the release and come back on the
// SAME recorded port -- the warm CTM has it frozen in MEMDA_PORT.
test('VM ensureFakeMemdaServer rebinds the recorded memdaPort once our own dead fake releases it', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8301] });
  harness.files.set('/vm-tmp/ports.json', JSON.stringify({
    port: 46000,
    memdaPort: 46001,
    dataDir: harness.api.DATA_DIR,
    server: { pid: 8102, start: 'ctm-birth', pgid: 8102 },
    fakeMemda: { pid: 8101, start: 'fake-birth', pgid: 8101 },
  }));
  // Three probes see the kernel still holding the number, the fourth finds it released.
  harness.unbindableProbes.set(46001, 3);
  assert.deepEqual(harness.listeners.get(46001), undefined, 'nothing LISTENs on the port: this is not a foreign listener');

  await harness.settle(harness.api.ensureFakeMemdaServer());

  assert.equal(harness.events.filter((event) => event === 'unbindable:46001').length, 3, 'the port wait really happened');
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }], 'our own recorded group is the one cleaned');
  assert.equal(harness.spawned.length, 1, 'exactly one respawn');
  const record = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  assert.equal(record.memdaPort, 46001, 'the replacement rebinds the SAME recorded port');
  assert.equal(record.fakeMemda.pid, 8301);
  assert.equal(record.server.pid, 8102, 'the live CTM half is untouched');
  // Second call: the new fake verifies as the listener, so nothing is respawned again.
  await harness.settle(harness.api.ensureFakeMemdaServer());
  assert.equal(harness.spawned.length, 1, 'a verified live fake is never respawned');
});

test('VM _waitForHealthy rejects a matching listener when the captured birth is null', async () => {
  const harness = makeLifecycleVm();
  harness.births.delete(8101);
  harness.listeners.set(46001, '8101');
  const proc = new EventEmitter();
  proc._recentStderr = '';
  await assert.rejects(
    () => harness.settle(harness.api._waitForHealthy({
      proc,
      record: { pid: 8101, start: null, pgid: 8101 },
      port: 46001,
      timeoutMs: 250, /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
      label: 'nullable-birth health',
    })),
    /nullable-birth health process identity is unavailable/,
  );
});

test('VM _waitForHealthy aborts an in-flight health request at deadline and ignores its late response', async () => {
  const harness = makeLifecycleVm({ pendingFetch: true });
  harness.listeners.set(46001, '8101');
  const proc = new EventEmitter();
  proc._recentStderr = '';
  const waiter = harness.api._waitForHealthy({
    proc,
    record: { pid: 8101, start: 'fake-birth', pgid: 8101 },
    port: 46001,
    timeoutMs: 250, /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
    label: 'pending health',
  });
  await harness.runNextTimer(); // poll starts the controlled fetch
  assert.equal(harness.pendingFetches.length, 1);
  await harness.runNextTimer(); // deadline settles the waiter
  await assert.rejects(waiter, /pending health did not start within/);
  const pending = harness.pendingFetches[0];
  assert.ok(pending.options?.signal, 'health fetch must receive an abort signal');
  assert.equal(pending.options.signal.aborted, true, 'deadline must abort the pending health request');
  pending.resolve({ ok: true });
  await Promise.resolve();
  assert.equal(harness.activeTimerCount(), 0, 'a late response cannot schedule another health poll');
});

test('VM _waitForHealthy timeout reports HTTP, birth, listener, and elapsed evidence', async () => {
  const listenerLookups = [];
  const harness = makeLifecycleVm({ pendingFetch: true, onListenerLookup: (port) => listenerLookups.push(port) });
  harness.births.set(8101, 'reused-birth');
  harness.listeners.set(46001, '9901');
  const proc = new EventEmitter();
  proc._recentStderr = '';
  const waiter = harness.api._waitForHealthy({
    proc, record: { pid: 8101, start: 'fake-birth', pgid: 8101 },
    port: 46001, timeoutMs: 250, label: 'ownership health', /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
  });
  await harness.runNextTimer();
  harness.pendingFetches[0].resolve({ ok: true, status: 200 });
  await Promise.resolve();
  await assert.rejects(() => harness.settle(waiter), (error) => {
    assert.match(error.message, /lastHttp=200/);
    assert.match(error.message, /birthMatch=false/);
    assert.match(error.message, /listenerMatch=unknown/);
    assert.match(error.message, /elapsedMs=250/);
    return true;
  });
  assert.deepEqual(listenerLookups, [], 'birth mismatch must short-circuit the lsof listener probe');
});

test('VM _waitForHealthy reports a missing listener after HTTP and birth both match', async () => {
  const listenerLookups = [];
  const harness = makeLifecycleVm({ pendingFetch: true, onListenerLookup: (port) => listenerLookups.push(port) });
  harness.listeners.delete(46001);
  const proc = new EventEmitter();
  proc._recentStderr = '';
  const waiter = harness.api._waitForHealthy({
    proc, record: { pid: 8101, start: 'fake-birth', pgid: 8101 },
    port: 46001, timeoutMs: 250, label: 'listener health', /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
  });
  await harness.runNextTimer();
  harness.pendingFetches[0].resolve({ ok: true, status: 200 });
  await Promise.resolve();
  await assert.rejects(() => harness.settle(waiter), (error) => {
    assert.match(error.message, /lastHttp=200/);
    assert.match(error.message, /birthMatch=true/);
    assert.match(error.message, /listenerMatch=false/);
    return true;
  });
  assert.deepEqual(listenerLookups, [46001]);
});

test('VM _waitForHealthy skips ownership probes after an unhealthy HTTP response', async () => {
  const birthLookups = [];
  const listenerLookups = [];
  const harness = makeLifecycleVm({
    pendingFetch: true,
    onBirth: ({ pid }) => birthLookups.push(pid),
    onListenerLookup: (port) => listenerLookups.push(port),
  });
  const proc = new EventEmitter();
  proc._recentStderr = '';
  const waiter = harness.api._waitForHealthy({
    proc, record: { pid: 8101, start: 'fake-birth', pgid: 8101 },
    port: 46001, timeoutMs: 250, label: 'HTTP health', /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
  });
  await harness.runNextTimer();
  harness.pendingFetches[0].resolve({ ok: false, status: 503 });
  await Promise.resolve();
  await assert.rejects(() => harness.settle(waiter), (error) => {
    assert.match(error.message, /lastHttp=503/);
    assert.match(error.message, /birthMatch=unknown/);
    assert.match(error.message, /listenerMatch=unknown/);
    return true;
  });
  assert.deepEqual(birthLookups, []);
  assert.deepEqual(listenerLookups, []);
});

test('VM _waitForHealthy finds its owned listener through trusted lsof when bare PATH lookup is missing', async () => {
  const commands = [];
  const harness = makeLifecycleVm({
    lsofErrors: { lsof: 'ENOENT' },
    onLsofCommand: (command) => commands.push(command),
    pendingFetch: true,
  });
  harness.listeners.set(46001, '8101');
  const proc = new EventEmitter();
  proc._recentStderr = '';
  const waiter = harness.api._waitForHealthy({
    proc, record: { pid: 8101, start: 'fake-birth', pgid: 8101 },
    port: 46001, timeoutMs: 250, label: 'owned listener', /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
  });
  await harness.runNextTimer();
  harness.pendingFetches[0].resolve({ ok: true, status: 200 });
  await Promise.resolve();
  await harness.settle(waiter);
  assert.deepEqual(commands, ['/usr/sbin/lsof'], 'ambient PATH must never choose the lsof executable');
});

test('VM _waitForHealthy falls back only on ENOENT and never accepts a foreign listener', async () => {
  const commands = [];
  const harness = makeLifecycleVm({
    lsofErrors: { lsof: 'ENOENT', '/usr/sbin/lsof': 'ENOENT' },
    onLsofCommand: (command) => commands.push(command),
    pendingFetch: true,
  });
  harness.listeners.set(46001, '9901');
  const proc = new EventEmitter();
  proc._recentStderr = '';
  const waiter = harness.api._waitForHealthy({
    proc, record: { pid: 8101, start: 'fake-birth', pgid: 8101 },
    port: 46001, timeoutMs: 250, label: 'foreign listener', /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
  });
  await harness.runNextTimer();
  harness.pendingFetches[0].resolve({ ok: true, status: 200 });
  await Promise.resolve();
  await assert.rejects(() => harness.settle(waiter), /listenerMatch=false/);
  assert.deepEqual(commands, ['/usr/sbin/lsof', '/usr/bin/lsof']);
});

test('VM _waitForHealthy fails closed on lsof refusal without trying another candidate', async () => {
  const commands = [];
  const harness = makeLifecycleVm({
    lsofErrors: { '/usr/sbin/lsof': 'EACCES' },
    onLsofCommand: (command) => commands.push(command),
    pendingFetch: true,
  });
  harness.listeners.set(46001, '8101');
  const proc = new EventEmitter();
  proc._recentStderr = '';
  const waiter = harness.api._waitForHealthy({
    proc, record: { pid: 8101, start: 'fake-birth', pgid: 8101 },
    port: 46001, timeoutMs: 250, label: 'refused listener', /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
  });
  await harness.runNextTimer();
  harness.pendingFetches[0].resolve({ ok: true, status: 200 });
  await Promise.resolve();
  await assert.rejects(() => harness.settle(waiter), /listenerMatch=false/);
  assert.deepEqual(commands, ['/usr/sbin/lsof']);
});

test('VM _waitForHealthy timeout reports a bounded fetch error without request details', async () => {
  const harness = makeLifecycleVm({ pendingFetch: true });
  const proc = new EventEmitter();
  proc._recentStderr = '';
  const waiter = harness.api._waitForHealthy({
    proc, record: { pid: 8101, start: 'fake-birth', pgid: 8101 },
    port: 46001, timeoutMs: 250, label: 'fetch health', /* fake-clock: the deadline is the subject, run on the VM virtual clock (makeLifecycleVm setTimeout/Date) */
  });
  await harness.runNextTimer();
  const refused = new Error('request URL contains sensitive query');
  refused.code = 'ECONNREFUSED';
  harness.pendingFetches[0].reject(refused);
  await Promise.resolve();
  await assert.rejects(() => harness.settle(waiter), (error) => {
    assert.match(error.message, /lastFetchError=ECONNREFUSED/);
    assert.match(error.message, /birthMatch=unknown/);
    assert.match(error.message, /listenerMatch=unknown/);
    assert.match(error.message, /elapsedMs=250/);
    assert.doesNotMatch(error.message, /sensitive query/);
    return true;
  });
});

test('VM globalTeardown cleans latest persisted identities instead of a stale local CTM child', async () => {
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());
  harness.births.set(8111, 'replacement-birth');
  harness.groups.add(8111);
  const current = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  harness.files.set('/vm-tmp/ports.json', JSON.stringify({
    ...current,
    server: { pid: 8111, start: 'replacement-birth', pgid: 8111 },
  }));
  await harness.settle(harness.api.globalTeardown());
  assert.deepEqual(harness.signals, [
    { pid: -8111, signal: 'SIGTERM' },
    { pid: -8101, signal: 'SIGTERM' },
  ]);
  assert.equal(harness.signals.some(({ pid }) => pid === -8102), false, 'stale local CTM identity is never selected');
});

test('VM cleanup waits for actual local child close after exit within the existing group grace budget', async () => {
  const harness = makeLifecycleVm({ closeDelayMs: 400, errorBeforeClose: true, groupUnknownBeforeClose: true });
  await harness.settle(harness.api.globalSetup());
  const started = harness.now();
  await harness.settle(harness.api.globalTeardown());
  assert.equal(harness.now() - started, 800, 'two local children each settle close without a second grace period');
  for (const pid of [8101, 8102]) assert.ok(harness.events.includes(`child-close:${pid}`));
  const removal = harness.events.indexOf('unlink:/vm-tmp/ports.json');
  for (const pid of [8101, 8102]) assert.ok(removal > harness.events.indexOf(`child-close:${pid}`), 'ownership record cannot be deleted before actual close');
  assert.equal(harness.files.has('/vm-tmp/ports.json'), false);
  assert.ok(harness.events.some(event => event.includes('process-group state unknown:')), 'transient pre-close uncertainty remains explicitly diagnosed');
});

test('VM raw-spawn close observation is installed before the synchronous birth lookup', async () => {
  const firstLookups = new Map();
  const harness = makeLifecycleVm({ onBirth: ({ pid, child }) => {
    if (child && !firstLookups.has(pid)) firstLookups.set(pid, child.listenerCount('close'));
  } });
  await harness.settle(harness.api.globalSetup());
  assert.deepEqual([...firstLookups.keys()], [8101, 8102]);
  for (const count of firstLookups.values()) assert.equal(count, 1, 'actual _recordProcess must attach before birth inspection');
  await harness.settle(harness.api.globalTeardown());
});

test('VM local close alone never waives live or unknown process groups', async () => {
  for (const unknown of [false, true]) {
    const harness = makeLifecycleVm({ groupsSurviveKill: true, groupLookupAlwaysUnknown: unknown });
    await harness.settle(harness.api.globalSetup());
    for (const { child } of harness.spawned) child.emit('close', 0, null);
    await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /Unable to verify render-harness process-group cleanup/);
    assert.ok(harness.files.has('/vm-tmp/ports.json'));
    if (unknown) assert.equal(harness.signals.some(row => row.signal === 'SIGKILL'), false);
  }
});

test('VM reused local birth remains unverified and cannot gain signal authority from a close observer', async () => {
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());
  for (const { pid } of harness.spawned) harness.births.set(pid, 'foreign-reused-birth');
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /Unable to verify render-harness process-group cleanup/);
  assert.deepEqual(harness.signals, []);
  assert.ok(harness.files.has('/vm-tmp/ports.json'));
});

test('VM exit and error without local close cannot qualify cleanup even when the recorded groups are absent', async () => {
  const harness = makeLifecycleVm({ omitClose: true, errorBeforeClose: true });
  await harness.settle(harness.api.globalSetup());
  const started = harness.now();
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /Unable to verify render-harness process-group cleanup/);
  assert.equal(harness.now() - started, 6000, 'no-close consumes exactly the two windows per group (the budget freshServerBudgetMs sizes)');
  assert.ok(harness.files.has('/vm-tmp/ports.json'));
  // The exited leaders' births no longer verify, so the SIGKILL attempt fails closed: nothing is signalled.
  assert.deepEqual(harness.signals, [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }]);
});

test('VM a leader still exiting when the SIGTERM window ends gets the SIGKILL window and is clean once close lands', async () => {
  // The server leader sat in the kernel's exiting state (ps stat "?Es"/"Z", group "absent" by EPERM Z/E)
  // past one 1500 ms window, so close was not observed in time and cleanup refused ("group_presence_unknown").
  // A child that closes in the second window is clean; one that never closes still refuses (test above).
  const harness = makeLifecycleVm({ closeDelayMs: 2000 });
  await harness.settle(harness.api.globalSetup());
  const started = harness.now();
  await harness.settle(harness.api.globalTeardown());
  assert.equal(harness.files.has('/vm-tmp/ports.json'), false);
  for (const pid of [8101, 8102]) assert.ok(harness.events.includes(`child-close:${pid}`));
  assert.ok(harness.now() - started <= 6000, 'never longer than the existing two windows per group');
});

test('VM owned close arriving after both signal windows is awaited and revalidated', async () => {
  const harness = makeLifecycleVm({ closeDelayMs: 10000 });
  await harness.settle(harness.api.globalSetup());
  await harness.settle(harness.api.globalTeardown());
  for (const pid of [8101, 8102]) {
    assert.ok(harness.events.includes(`child-close:${pid}`), 'cleanup requires the actual native close');
  }
  assert.equal(harness.files.has('/vm-tmp/ports.json'), false);
  assert.deepEqual(harness.signals, [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }],
    'an exited leader with no verified birth gains no further signal authority');
});

test('VM a late owned close that re-reveals a live group cannot claim cleanup and preserves the record', async () => {
  // The exact owned child closes after both signal windows (so the group read 'exiting' at each window
  // end), but the group is still live when revalidated. Close alone is never proof: cleanup refuses and
  // the ownership record survives for a later diagnostic/teardown.
  const harness = makeLifecycleVm({ closeDelayMs: 10000, groupStateAfterClose: 'alive' });
  await harness.settle(harness.api.globalSetup());
  const started = harness.now();
  const teardown = harness.api.globalTeardown();
  let outcome = null;
  teardown.then(() => { outcome = 'resolved'; }, (error) => { outcome = error; });
  // Drive only the timers due before the controlled late close (the two 1500 ms signal windows per
  // group, then the 100 ms group-state polls); the late close itself is the timer at started + 10000.
  while (harness.nextDue() !== null && harness.nextDue() < started + 10000) {
    if (!await harness.runNextTimer()) break;
  }
  assert.equal(outcome, null, 'cleanup is still awaiting the real owned close, not a wall-clock deadline');
  assert.ok(harness.signals.length >= 1, 'the owned group was signalled');
  assert.equal(harness.signals.every((row) => row.signal === 'SIGTERM'), true,
    'a pending native close is never escalated to SIGKILL, however long the group has read exiting');
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'the ownership record is preserved while the close is pending');
  await assert.rejects(() => harness.settle(teardown), /Unable to verify render-harness process-group cleanup/);
  for (const pid of [8101, 8102]) assert.ok(harness.events.includes(`child-close:${pid}`));
  assert.deepEqual(harness.signals, [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }],
    'a closed child whose group is still live gains no further signal authority');
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'a live group after close is never reclassified as absence');
});

// The OTHER `group_survived_kill` report site (the post-window path that awaits the real owned close):
// same enrichment, but driven through the real VM lifecycle and the real reporter, so what is asserted is
// the logged line the gate would print -- a leader whose `close` landed while its group still read 'alive'.
test('VM a group still alive after the owned close is reported with its surviving members', async () => {
  const harness = makeLifecycleVm({ closeDelayMs: 10000, groupStateAfterClose: 'alive' });
  const survivors = [{ pid: 8102, ppid: 7000, pgid: 8102, stat: 'Z', etime: '00:12', command: 'node -e render-subprocess.js' }];
  const scanned = [];
  await harness.settle(harness.api.globalSetup());
  // Stubbed through module.exports exactly as the production code resolves it.
  harness.api._processGroupSurvivorDetail = (pgid) => { scanned.push(pgid); return survivors; };
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /Unable to verify render-harness process-group cleanup/);
  const reports = harness.events.filter((event) => event.startsWith('error:[render-test] unresolved owned-process cleanup (group_survived_kill)'));
  assert.equal(reports.length, 2, `both recorded groups refuse with the group-survived-kill reason: ${JSON.stringify(harness.events.filter((e) => e.startsWith('error:')))}`);
  for (const report of reports) {
    assert.deepEqual(JSON.parse(report.slice(report.indexOf('{'))).survivors, survivors,
      'the logged refusal names the survivors, not just the reason');
  }
  assert.deepEqual([...scanned].sort((a, b) => a - b), [8101, 8102], 'each refused group was scanned by its own pgid');
});

test('VM a late owned close that leaves the group unknown cannot claim cleanup and preserves the record', async () => {
  const harness = makeLifecycleVm({ closeDelayMs: 10000, groupStateAfterClose: 'unknown' });
  await harness.settle(harness.api.globalSetup());
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /Unable to verify render-harness process-group cleanup/);
  for (const pid of [8101, 8102]) assert.ok(harness.events.includes(`child-close:${pid}`), 'the real close was still awaited');
  assert.deepEqual(harness.signals, [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }]);
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'unknown after close is never reclassified as absence');
});

test('VM an owned child already exiting before cleanup is awaited through its real close without new signal authority', async () => {
  // The recorded leader already exited before cleanup started (its stdio close still pending) and its
  // current birth no longer verifies, so no terminating signal is authorized. The group already reads
  // 'exiting'; the exact owned child's real close is still a valid lifetime proof, so cleanup must await
  // it and only then report absence, preserving the ownership record until it lands.
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());
  // Arm the scenario ONLY after the boot finished: arming at spawn time would let settle() advance the
  // close during the health poll, and the emitted early 'exit' would abort globalSetup ("Server exited
  // early"). The 20000 ms delay is virtual (fake) time and sits far beyond the two 1500 ms grace deadlines,
  // so the close is unambiguously pending while the mid-flight assertions run.
  const closeAt = harness.armAlreadyExiting({ delayMs: 20000 });
  const teardown = harness.api.globalTeardown();
  let outcome = null;
  teardown.then(() => { outcome = 'resolved'; }, (error) => { outcome = error; });
  // Drive only the timers due before the controlled close (the 1500 ms grace deadline and its 100 ms
  // polls per group); the close itself is the timer at closeAt. The loop is bounded by that controlled
  // schedule, not by a fixed turn count.
  while (harness.nextDue() !== null && harness.nextDue() < closeAt) {
    if (!await harness.runNextTimer()) break;
  }
  assert.equal(outcome, null, 'cleanup is still awaiting the real owned close, not a wall-clock deadline');
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'the ownership record is preserved until the real close lands');
  await harness.settle(teardown);
  for (const { pid } of harness.spawned) {
    assert.ok(harness.events.includes(`child-close:${pid}`), 'cleanup completes only after the actual native close');
  }
  assert.equal(harness.files.has('/vm-tmp/ports.json'), false);
  assert.deepEqual(harness.signals, [], 'an unverified birth never gains signal authority, even for an already-exiting group');
});

test('VM globalTeardown preserves records and refuses a live group whose leader birth is unknown', async () => {
  const harness = makeLifecycleVm({ unknownBirthFake: true });
  harness.groups.add(8101);
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /Unable to verify render-harness process-group cleanup/);
  assert.deepEqual(harness.signals, []);
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'unresolved cleanup preserves the ownership record');
});

test('VM group lookup uncertainty refuses termination and preserves the port record', async () => {
  const harness = makeLifecycleVm({ groupLookupUnknown: true });
  await harness.settle(harness.api.globalSetup());
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /Unable to verify render-harness process-group cleanup/);
  assert.deepEqual(harness.signals, [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }]);
  assert.ok(harness.files.has('/vm-tmp/ports.json'));
  const diagnostic = harness.events.find((event) => event.startsWith('warn:[render-test] process-group state unknown:'));
  assert.ok(diagnostic, 'non-ESRCH group lookup must emit a read-only diagnostic');
  assert.match(diagnostic, /"pgid":8102/);
  assert.match(diagnostic, /"code":"EPERM"/);
  assert.match(diagnostic, /"errno":1/);
  assert.match(diagnostic, /"members":\[\{"pid":8102,"pgid":8102,/, 'the VM ps stub supplies the live member that keeps the group unknown');
});

test('VM transient unknown group state continues polling to proven absence without another terminating signal', async () => {
  const harness = makeLifecycleVm({ groupsSurviveKill: true, groupStateSequence: ['unknown', 'absent'] });
  harness.groups.add(8101); // a live member, so the injected EPERM reads 'unknown', not an empty group
  const record = { pid: 8101, start: 'fake-birth', pgid: 8101 };
  let cleaned = null;
  await harness.settle(harness.api._cleanupRecordedProcess(record).then((result) => { cleaned = result; }));
  assert.equal(cleaned, true);
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }]);
  assert.equal(harness.groups.has(8101), false, 'only a later read-only absence observation completes cleanup');
  assert.equal(harness.now(), 100, 'the existing 100ms poll reaches the next controlled observation');
});

test('VM a leader that exits before the post-window kill check leaves no unproven group and no unresolved report', async () => {
  // On a loaded host: SIGTERM was
  // authorized and sent, the host held the server past the 1500 ms window, and by the SIGKILL
  // authorization check the leader had exited -- so no SIGKILL was sent (correct: no signal authority) but
  // cleanup reported `leader_identity_changed_before_kill` and globalTeardown threw although the group was
  // by then provably absent. Losing signal authority is not losing the teardown: the absence is still
  // provable read-only, exactly as the SIGTERM-not-authorized path above already does it.
  const harness = makeLifecycleVm({ groupsSurviveKill: true, leaderExitAfterBirthLookup: 2 });
  harness.groups.add(8101);
  const record = { pid: 8101, start: 'fake-birth', pgid: 8101 };
  let cleaned = null;
  await harness.settle(harness.api._cleanupRecordedProcess(record).then((result) => { cleaned = result; }));
  assert.equal(cleaned, true, 'a group that is provably gone is clean even though the post-window signal was unauthorized');
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }],
    'an exited leader authorizes no further signal, and a bare group SIGKILL is never sent in its place');
  assert.equal(harness.now(), 1500, 'the absence read is immediate: the read-only window costs no extra grace');
  assert.equal(harness.groups.has(8101), false);
  const reports = harness.events.filter((event) => event.startsWith('error:[render-test] unresolved owned-process cleanup'));
  assert.deepEqual(reports, [], 'a group proven absent after the window is never reported as unresolved');
});

test('VM a live group whose leader exits before the post-window kill check stays unresolved and never gains a bare signal', async () => {
  // Same moment as the test above, but the group outlives its leader (the exact observed hazard): the
  // leader is gone, so no SIGKILL can be authorized -- and the group itself is still live, so a raw
  // `kill(-pgid, SIGKILL)` would be an unowned group signal. Cleanup stays false and names the real
  // condition instead of laundering the live group into absence.
  const harness = makeLifecycleVm({ groupsSurviveKill: true, leaderExitAfterBirthLookup: 2, leaderExitDropsGroup: false });
  harness.groups.add(8101);
  const record = { pid: 8101, start: 'fake-birth', pgid: 8101 };
  let cleaned = null;
  await harness.settle(harness.api._cleanupRecordedProcess(record).then((result) => { cleaned = result; }));
  assert.equal(cleaned, false);
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }],
    'a live group whose leader birth no longer verifies is never signalled again');
  assert.equal(harness.now(), 3000, 'the live group still gets the read-only window before the refusal');
  assert.equal(harness.groups.has(8101), true, 'a live group is never reclassified as absence');
  // The failed SIGKILL authorization itself already emits its own 'leader_identity_unverified' line (from
  // _signalRecordedProcess, unchanged here); what this path must still add is the cleanup refusal naming
  // the actual condition -- the leader identity changed before the kill.
  const diagnostic = harness.events.find((event) => event.startsWith('error:[render-test] unresolved owned-process cleanup (leader_identity_changed_before_kill)'));
  assert.ok(diagnostic, 'the refusal names the leader-identity change, not a bare group signal');
});

test('VM forever-unknown group state reaches the existing deadline, preserves the record, and never authorizes SIGKILL', async () => {
  const harness = makeLifecycleVm({ groupsSurviveKill: true, groupLookupAlwaysUnknown: true });
  await harness.settle(harness.api.globalSetup());
  const teardownStartedAt = harness.now();
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /Unable to verify render-harness process-group cleanup/);
  assert.deepEqual(harness.signals, [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }]);
  assert.equal(harness.now() - teardownStartedAt, 3000, 'each owned group consumes the current 1500ms grace deadline');
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'unknown is never reclassified as absence or allowed to delete the ownership record');
});

test('VM restartServer gracefully cleans persisted children before spawning distinct replacements', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202] });
  await harness.settle(harness.api.globalSetup());
  await harness.settle(harness.api.restartServer());
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102, 8201, 8202]);
  assert.deepEqual(harness.signals.slice(0, 2), [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }]);
  const info = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  assert.equal(info.server.pid, 8202);
  assert.equal(info.fakeMemda.pid, 8201);
});

test('VM restart cleanup refusal identifies the unresolved owned group without signaling an unknown one', async () => {
  const harness = makeLifecycleVm({ groupLookupAlwaysUnknown: true });
  await harness.settle(harness.api.globalSetup());
  await assert.rejects(() => harness.settle(harness.api.restartServer()), /Unable to verify render-harness restart cleanup/);
  const diagnostic = harness.events.find(event => event.startsWith('error:[render-test] restart cleanup refused:'));
  assert.ok(diagnostic, 'restart failure must identify the group and ownership state for diagnosis');
  assert.match(diagnostic, /"serverClean":false/);
  assert.match(diagnostic, /"fakeClean":false/);
  assert.match(diagnostic, /"groupState":"unknown"/);
  assert.equal(harness.signals.some(row => row.signal === 'SIGKILL'), false);
});

test('VM restartServer abrupt path still proves old group absence before distinct replacements', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8301, 8302] });
  await harness.settle(harness.api.globalSetup());
  await harness.settle(harness.api.restartServer({ abrupt: true }));
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102, 8301, 8302]);
  assert.deepEqual(harness.signals.slice(0, 2), [{ pid: -8102, signal: 'SIGKILL' }, { pid: -8101, signal: 'SIGTERM' }]);
});

test('VM restartServer persists a nullable replacement identity before rejecting without signaling its live group', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8501, 8502], nullBirthPids: [8502] });
  await harness.settle(harness.api.globalSetup());
  await assert.rejects(() => harness.settle(harness.api.restartServer()), (error) => {
    assert.match(error.message, /Unable to verify partial render-harness restart cleanup/);
    assert.match(error.cause?.message || '', /CTM server process identity is unavailable/);
    return true;
  });
  const info = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  assert.deepEqual(info.server, { pid: 8502, start: null, pgid: 8502 });
  assert.equal(harness.signals.some(({ pid }) => Math.abs(pid) === 8502), false);
  assert.ok(harness.groups.has(8502), 'unverifiable replacement group remains recorded, never signaled');
});

// The restart-time beforeSpawn seam (exact verified-stop and failure): the
// restart-time callback is the ONLY supported moment at
// which a test may touch the closed temporary database -- old CTM/fake groups proven stopped, no new
// fake or CTM child in existence, the port pair genuinely held. These cases pin the ORDER, both port
// policies, the refusal-before-side-effects rule, lease release on failure, and once-per-restart (never
// once-per-collision) semantics using the VM's own event/signal/lease observations -- no wall clock.
test('VM restartServer refuses a non-function beforeSpawn before the port file is read or anything is spawned', async () => {
  const harness = makeLifecycleVm();
  await assert.rejects(
    () => harness.settle(harness.api.restartServer({ beforeSpawn: {} })),
    /beforeSpawn must be a function \(got object\)/,
  );
  assert.deepEqual(harness.events, [], 'the refusal precedes getServerInfo, so no port file, reservation or spawn is touched');
  assert.deepEqual(harness.spawned, []);
  assert.deepEqual(harness.signals, []);
});

test('VM restartServer invalid beforeSpawn types never stop, signal, reserve over, or respawn the running pair', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202] });
  await harness.settle(harness.api.globalSetup());
  const baseline = {
    spawned: harness.spawned.length,
    signals: harness.signals.length,
    reservations: harness.events.filter((event) => event.startsWith('reserve:')).length,
    groups: [...harness.groups].sort((a, b) => a - b),
  };
  for (const [value, seen] of [['not-a-function', 'string'], [null, 'null'], [7, 'number'], [true, 'boolean']]) {
    await assert.rejects(
      () => harness.settle(harness.api.restartServer({ beforeSpawn: value })),
      new RegExp(`beforeSpawn must be a function \\(got ${seen}\\)`),
    );
  }
  assert.equal(harness.spawned.length, baseline.spawned);
  assert.equal(harness.signals.length, baseline.signals, 'no verified-stop signal is ever sent for an invalid callback');
  assert.equal(harness.events.filter((event) => event.startsWith('reserve:')).length, baseline.reservations);
  assert.deepEqual([...harness.groups].sort((a, b) => a - b), baseline.groups, 'the live pair keeps running');
  assert.equal(JSON.parse(harness.files.get('/vm-tmp/ports.json')).server.pid, 8102, 'the persisted identity is untouched');
});

test('VM restartServer same-policy beforeSpawn runs once after the verified stop, under the re-held pair, before any new spawn', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202] });
  await harness.settle(harness.api.globalSetup());
  const dataDir = harness.api.getServerInfo().dataDir;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = [];
  let entered = false;
  const restarting = harness.api.restartServer({
    beforeSpawn: async (dir) => {
      entered = true;
      seen.push({
        dir,
        spawned: harness.spawned.map(({ pid }) => pid),
        groups: [...harness.groups].sort((a, b) => a - b),
        held: vmHeldLeases(harness.events),
        signals: harness.signals.map(({ pid, signal }) => `${pid}:${signal}`),
      });
      await gate;
    },
  });
  await vmWaitFor(harness, () => entered, 'the same-policy beforeSpawn callback to run');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].dir, dataDir, 'the callback receives the already-validated isolated data dir');
  assert.deepEqual(seen[0].spawned, [8101, 8102], 'no replacement fake or CTM child exists while the callback runs');
  assert.deepEqual(seen[0].groups, [], 'the old CTM and fake groups are proven absent first');
  assert.deepEqual(seen[0].signals, ['-8102:SIGTERM', '-8101:SIGTERM']);
  assert.deepEqual(
    seen[0].held,
    [46000, 46001],
    'the freed pair is genuinely re-held (re-bound), not merely probed, across the callback',
  );
  release();
  await harness.settle(restarting);
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102, 8201, 8202], 'the restart still spawns its distinct replacement pair');
  assert.equal(seen.length, 1, 'the callback runs exactly once per restart');
});

test('VM restartServer fresh-policy beforeSpawn runs under that attempt held reservation before any new spawn', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202] });
  await harness.settle(harness.api.globalSetup());
  const dataDir = harness.api.getServerInfo().dataDir;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const seen = [];
  let entered = false;
  const restarting = harness.api.restartServer({
    portPolicy: 'fresh',
    beforeSpawn: async (dir) => {
      entered = true;
      seen.push({
        dir,
        spawned: harness.spawned.map(({ pid }) => pid),
        groups: [...harness.groups].sort((a, b) => a - b),
        held: vmHeldLeases(harness.events),
      });
      await gate;
    },
  });
  await vmWaitFor(harness, () => entered, 'the fresh-policy beforeSpawn callback to run');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].dir, dataDir);
  assert.deepEqual(seen[0].spawned, [8101, 8102], 'the fresh policy spawns nothing before the callback');
  assert.deepEqual(seen[0].groups, [], 'the abandoned old pair is still proven stopped first');
  assert.deepEqual(
    seen[0].held,
    [46002, 46003],
    'the callback runs at the prepare seam of the attempt that is actually holding its new pair',
  );
  release();
  await harness.settle(restarting);
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102, 8201, 8202]);
  assert.equal(seen.length, 1);
});

test('VM restartServer same-policy beforeSpawn throw releases both held leases and propagates wrapped with zero new spawn', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202] });
  await harness.settle(harness.api.globalSetup());
  // The event index is captured AT CALLBACK ENTRY, because the harness's own bind probes for the
  // same ports also emit close: events (globalSetup probes 46001, and _reservePortWhenFree probes
  // are closed immediately). Only closes AFTER this index can be attributed to the failure path.
  let entryIndex = null;
  const thrown = Object.assign(new Error('seed refused'), { code: 'EPERM' });
  await assert.rejects(
    () => harness.settle(harness.api.restartServer({
      beforeSpawn: async () => { entryIndex = harness.events.length; throw thrown; },
    })),
    (error) => {
      assert.match(error.message, /beforeSpawn failed: seed refused/);
      assert.equal(error.cause, thrown, 'the original callback failure is preserved as the cause');
      assert.equal(error.renderPortCollision, undefined, 'a callback failure is never a retryable spawn collision');
      return true;
    },
  );
  assert.ok(Number.isInteger(entryIndex), 'the callback ran');
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102], 'a throwing callback authorizes no replacement spawn');
  assert.deepEqual(harness.signals.map(({ pid }) => pid), [-8102, -8101], 'the failure is not a spawn collision and signals nothing new');
  assert.deepEqual(
    harness.events.slice(entryIndex).filter((event) => event === 'close:46000' || event === 'close:46001'),
    ['close:46000', 'close:46001'],
    'both held leases are closed after the callback failed, so a thrown seed cannot leak the pair',
  );
  assert.deepEqual(vmHeldLeases(harness.events), [], 'no lease is left held after the failed restart');
});

test('VM restartServer fresh-policy beforeSpawn throw closes the held pair and never retries', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202, 8301, 8302] });
  await harness.settle(harness.api.globalSetup());
  let entryIndex = null;
  await assert.rejects(
    () => harness.settle(harness.api.restartServer({
      portPolicy: 'fresh',
      beforeSpawn: async () => { entryIndex = harness.events.length; throw new Error('seed refused'); },
    })),
    /beforeSpawn failed: seed refused/,
  );
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102], 'an untagged callback throw is never treated as a port collision');
  assert.deepEqual(
    harness.events.slice(entryIndex).filter((event) => event === 'close:46002' || event === 'close:46003'),
    ['close:46002', 'close:46003'],
    'the attempt pair holding the callback is closed exactly once',
  );
  assert.deepEqual(vmHeldLeases(harness.events), [], 'no lease survives the failed fresh restart');
});

test('VM restartServer a tagged beforeSpawn failure never becomes a successful collision retry', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202, 8301, 8302] });
  await harness.settle(harness.api.globalSetup());
  let calls = 0;
  let entryIndex = null;
  const failure = Object.assign(new Error('seed tagged collision'), { code: 'EADDRINUSE', renderPortCollision: true });
  await assert.rejects(() => harness.settle(harness.api.restartServer({ portPolicy: 'fresh',
    beforeSpawn: async () => { calls += 1; entryIndex = harness.events.length; throw failure; } })),
  (error) => {
    assert.match(error.message, /beforeSpawn failed: seed tagged collision/);
    assert.equal(error.cause, failure, 'the tagged original is preserved as the cause, not forwarded as the failure');
    assert.equal(error.code, undefined, 'the wrapper must not carry the collision code');
    assert.equal(error.renderPortCollision, undefined, 'the wrapper must not authorize the collision retry');
    return true;
  });
  assert.equal(calls, 1);
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102], 'failed seed authorizes no replacement child');
  assert.deepEqual(vmHeldLeases(harness.events), [], 'failed preparation releases the pair');
  assert.deepEqual(
    harness.events.slice(entryIndex).filter((event) => event === 'close:46002' || event === 'close:46003'),
    ['close:46002', 'close:46003'],
  );
});

test('VM restartServer fresh-policy beforeSpawn runs once across a tagged port-collision retry', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8201, 8202, 8301, 8302], ctmCollisionPids: [8202] });
  await harness.settle(harness.api.globalSetup());
  const observed = [];
  await harness.settle(harness.api.restartServer({
    portPolicy: 'fresh',
    beforeSpawn: async (dir) => { observed.push({ dir, spawned: harness.spawned.map(({ pid }) => pid) }); },
  }));
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102, 8201, 8202, 8301, 8302], 'the first attempt collided and the loop retried on a new pair');
  assert.equal(observed.length, 1, 'a successful seed is never repeated by a later collision attempt');
  assert.deepEqual(observed[0].spawned, [8101, 8102], 'the single callback ran before the first attempt spawned anything');
  assert.equal(JSON.parse(harness.files.get('/vm-tmp/ports.json')).server.pid, 8302);
});

// ── focused fixture-protocol cases ───────────────────────────────────────────────────────────────
// These run the ACTUAL fixture script in-process (no provider, no bridge, no port) and pin the four
// concrete fixture-protocol defects plus the generation acceptance fix.
const FIXTURE_THREAD = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const FIXTURE_MARKER = 'VMFIX';

test('fixture: a provider-thread keyed control file configures a launch whose CTM id is unknown in advance', async () => {
  const vmFixture = makeModelEvidenceFixtureVm({
    cliArgs: ['--resume', FIXTURE_THREAD],
    controlFiles: {
      // No `<ctm-session-uuid>.json` exists: a real attach allocates the tab UUID and spawns the child
      // before it can answer, so the controls must be preinstallable under the PROVIDER thread.
      [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: FIXTURE_MARKER, initial: 'claude-sonnet-5-1' },
    },
  });
  await vmFixture.flush();
  const receipt = vmFixture.readReceipt(FIXTURE_MARKER);
  assert.equal(receipt.providerThreadId, FIXTURE_THREAD, 'the provider-keyed control was honoured');
  assert.equal(receipt.marker, FIXTURE_MARKER);
  assert.equal(receipt.ctmSessionId, vmFixture.vmProcess.env.CTM_SESSION_ID, 'the CTM id is the actual env value, never derived from the thread');
  assert.equal(receipt.resumedArgvThread, FIXTURE_THREAD);
  assert.equal(receipt.controlSources.thread, 'file');
  assert.equal(vmFixture.exitCode(), null, 'the fixture did not refuse');
  assert.match(vmFixture.stdout(), /MODEL_EVIDENCE_READY claude VMFIX/);
});

test('fixture: an explicit CTM-id control file wins over the provider-thread file', async () => {
  const ctmId = '11111111-2222-4333-8444-555555555555';
  const vmFixture = makeModelEvidenceFixtureVm({
    cliArgs: ['--resume', FIXTURE_THREAD],
    controlFiles: {
      [`${ctmId}.json`]: { thread: FIXTURE_THREAD, marker: 'CTMWINS', initial: 'claude-opus-5-1' },
      [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: 'PROVIDERLOSES', initial: 'claude-sonnet-5-1' },
    },
  });
  await vmFixture.flush();
  const receipt = vmFixture.readReceipt('CTMWINS');
  assert.equal(receipt.initialModel, 'claude-opus-5-1');
  assert.equal(receipt.controlSources.initial, 'file');
});

test('fixture: refuses loudly when the launch thread disagrees with the closed control', async () => {
  const vmFixture = makeModelEvidenceFixtureVm({
    cliArgs: ['--resume', FIXTURE_THREAD],
    controlFiles: {
      [`provider-${FIXTURE_THREAD}.json`]: { thread: '99999999-8888-4777-8666-555555555555', marker: FIXTURE_MARKER, initial: 'claude-sonnet-5-1' },
    },
  });
  await vmFixture.flush();
  assert.equal(vmFixture.exitCode(), 2);
  assert.match(vmFixture.stdout(), /MODEL_EVIDENCE_REFUSED:provider_thread_mismatch/);
  assert.equal(vmFixture.spawns.length, 0, 'a refused launch never runs the bridge');
});

test('fixture: paints its acknowledgement into the retained frame instead of clearing it', async () => {
  const vmFixture = makeModelEvidenceFixtureVm({
    cliArgs: ['--resume', FIXTURE_THREAD],
    controlFiles: { [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: FIXTURE_MARKER, initial: 'claude-sonnet-5-1' } },
  });
  await vmFixture.flush();
  await vmFixture.send(`CTM_MODEL_EVENT ${JSON.stringify({ seq: 1, kind: 'switch', model: 'claude-opus-5-1', effort: 'high', source: 'picker', requestedModel: 'claude-opus-5-1', outcome: null })}\n`);
  assert.equal(vmFixture.spawns.length, 1, 'the real bridge subprocess seam was invoked once');
  const stdout = vmFixture.stdout();
  const ack = `MODEL_ACK:${FIXTURE_MARKER}:1`;
  assert.ok(stdout.includes(ack), 'the acknowledgement reached stdout');
  // The RETAINED frame is the LAST write on that terminal: the acknowledgement must appear inside it,
  // after the last screen clear, so the parsed buffer keeps it.
  const frames = vmFixture.out.filter((chunk) => chunk.includes('\x1b[2J'));
  const lastFrame = frames[frames.length - 1];
  assert.ok(lastFrame.includes(ack), 'the acknowledgement survives inside the last painted frame');
  assert.ok(!/\x1b\[2J(?![\s\S]*MODEL_ACK)/.test(stdout.slice(stdout.lastIndexOf(ack))), 'nothing clears the frame after the acknowledgement');
  const receipt = vmFixture.readReceipt(FIXTURE_MARKER);
  assert.equal(receipt.events.length, 1);
  assert.equal(receipt.events[0].appliedDetail, 'bridge_exit_0');
});

test('fixture: reports a NONZERO bridge exit as a failed application, not a success', async () => {
  const vmFixture = makeModelEvidenceFixtureVm({
    cliArgs: ['--resume', FIXTURE_THREAD],
    bridgeExitCode: 3,
    controlFiles: { [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: FIXTURE_MARKER, initial: 'claude-sonnet-5-1' } },
  });
  await vmFixture.flush();
  await vmFixture.send(`CTM_MODEL_EVENT ${JSON.stringify({ seq: 1, kind: 'switch', model: 'claude-opus-5-1', effort: null, source: 'command', requestedModel: null, outcome: null })}\n`);
  const receipt = vmFixture.readReceipt(FIXTURE_MARKER);
  assert.equal(receipt.events[0].appliedDetail, 'bridge_exit_3');
  assert.ok(!vmFixture.stdout().includes(`MODEL_ACK:${FIXTURE_MARKER}:1`), 'a nonzero bridge exit is never acknowledged as applied');
  assert.match(vmFixture.stdout(), /MODEL_REFUSED:VMFIX:bridge_exit_3/);
});

test('fixture: retains a fragmented CTM_MODEL_EVENT prefix and writes exactly one evidence record and one acknowledgement', async () => {
  const vmFixture = makeModelEvidenceFixtureVm({
    cliArgs: ['--resume', FIXTURE_THREAD],
    controlFiles: { [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: FIXTURE_MARKER, initial: 'claude-sonnet-5-1' } },
  });
  await vmFixture.flush();
  const payload = JSON.stringify({ seq: 4, kind: 'turn', model: 'claude-fable-5-1', effort: 'high', source: 'transcript:turn', requestedModel: null, outcome: 'completed' });
  // Stream chunk boundaries are not command boundaries: each fragment is delivered separately.
  await vmFixture.send('CTM_');
  await vmFixture.send('MODEL_EVENT');
  await vmFixture.send(` ${payload}`);
  await vmFixture.send('\n');
  const stdout = vmFixture.stdout();
  assert.equal((stdout.match(new RegExp(`MODEL_ACK:${FIXTURE_MARKER}:4`, 'g')) || []).length, 1, 'exactly one acknowledgement');
  assert.ok(!/INPUT:CTM_/.test(stdout), 'a command prefix is never echoed as ordinary input');
  const receipt = vmFixture.readReceipt(FIXTURE_MARKER);
  assert.equal(receipt.events.length, 1);
  assert.equal(receipt.events[0].seq, 4);
  const lines = fs.readFileSync(receipt.transcriptPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.filter((line) => line.type === 'assistant').length, 4, 'three initial turns plus exactly one event record');
  assert.equal(lines.filter((line) => JSON.stringify(line).includes(`${FIXTURE_MARKER}:SEQ-4`)).length, 1);
});

test('fixture: accepts a canonical timestamp-scale process generation and keeps it exact in the receipt', async () => {
  const generation = String(Date.now());
  assert.ok(generation.length >= 13, 'the historical floor is a 13-digit Date.now()-scale value');
  const vmFixture = makeModelEvidenceFixtureVm({
    cliArgs: ['--resume', FIXTURE_THREAD],
    env: { CTM_MODEL_PROCESS_GENERATION: generation },
    controlFiles: { [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: FIXTURE_MARKER, initial: 'claude-sonnet-5-1' } },
  });
  await vmFixture.flush();
  assert.equal(vmFixture.exitCode(), null, 'a real safe-integer generation is not refused by a digit-count ceiling');
  const receipt = vmFixture.readReceipt(FIXTURE_MARKER);
  assert.equal(receipt.processGeneration, Number(generation));
  assert.equal(receipt.modelEnv.CTM_MODEL_PROCESS_GENERATION, generation);
  assert.ok(Number.isSafeInteger(receipt.processGeneration));
});

test('fixture: rejects a non-canonical generation instead of coercing it', async () => {
  for (const bad of ['0', '007', '-1', '1e5', ' 7', '9'.repeat(17)]) {
    const vmFixture = makeModelEvidenceFixtureVm({
      cliArgs: ['--resume', FIXTURE_THREAD],
      env: { CTM_MODEL_PROCESS_GENERATION: bad },
      controlFiles: { [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: FIXTURE_MARKER, initial: 'claude-sonnet-5-1' } },
    });
    await vmFixture.flush();
    assert.equal(vmFixture.exitCode(), 2, `generation ${JSON.stringify(bad)} is refused`);
    assert.match(vmFixture.stdout(), /MODEL_EVIDENCE_REFUSED:process_generation_invalid/);
  }
});

test('fixture: orders initial evidence at or before now and continues Codex ordinals after the initial ones', async () => {
  const startedAt = Date.now();
  const vmFixture = makeModelEvidenceFixtureVm({
    agent: 'codex',
    cliArgs: ['resume', FIXTURE_THREAD],
    controlFiles: { [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: FIXTURE_MARKER, initial: 'gpt-5.6-terra' } },
  });
  await vmFixture.flush();
  const receipt = vmFixture.readReceipt(FIXTURE_MARKER);
  const initial = fs.readFileSync(receipt.transcriptPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const stamps = initial.map((line) => Date.parse(line.timestamp));
  assert.ok(stamps.every(Number.isFinite), 'every initial record carries a parseable timestamp');
  // Read the wall clock into a local on its own line, then assert against it. The comparison
  // (and its +1 ms slack) is unchanged; only the clock read moved off the assertion line.
  const assertedAt = Date.now();
  assert.ok(stamps.every((stamp) => stamp <= assertedAt + 1), 'no initial record is future-dated relative to the fixture start');
  assert.ok(stamps.every((stamp, index) => index === 0 || stamp > stamps[index - 1]), 'initial records increase strictly');
  assert.ok(stamps[0] >= startedAt - 10_000, 'initial evidence sits near the fixture start, not hours away');
  // The painted marker strings must exist in the REAL rollout text too.
  const text = fs.readFileSync(receipt.transcriptPath, 'utf8');
  for (const turn of [1, 2, 3]) assert.ok(text.includes(`${FIXTURE_MARKER}:TURN-${turn}`), `rollout text carries ${FIXTURE_MARKER}:TURN-${turn}`);
  const initialOrdinals = initial.filter((line) => Number.isInteger(line.ordinal)).map((line) => line.ordinal);
  const settingsOrdinal = initial.find((line) => line.payload?.type === 'thread_settings_applied').ordinal;
  assert.ok(initialOrdinals.every((value, index) => index === 0 || value > initialOrdinals[index - 1]), 'initial ordinals increase strictly');
  assert.equal(settingsOrdinal, Math.max(...initialOrdinals), 'the settings record carries the LAST initial ordinal');

  await vmFixture.send(`CTM_MODEL_EVENT ${JSON.stringify({ seq: 1, kind: 'selection', model: 'gpt-5.6-sol', effort: 'high', source: 'command', requestedModel: null, outcome: null })}\n`);
  const after = fs.readFileSync(receipt.transcriptPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const appended = after[after.length - 1];
  assert.equal(appended.payload.type, 'thread_settings_applied');
  assert.ok(appended.ordinal > settingsOrdinal, 'a later event ordinal continues AFTER the initial sequence, never restarts at 1');
  assert.ok(Date.parse(appended.timestamp) > stamps[stamps.length - 1], 'a later event timestamp is strictly after the initial stream');
  const updated = vmFixture.readReceipt(FIXTURE_MARKER);
  assert.equal(updated.events[0].appliedDetail, 'thread_settings_applied');
});

// The fixture has TWO different clocks and this case pins the difference with a
// deterministic one instead of by waiting. The bootstrap stream is a backdated HISTORICAL run clamped
// to the wall clock; an interactive event must carry the clock as it is AT EMISSION. The defect this
// exists for stamped the interactive record from the bootstrap counter (`bootAt - 3_000 + n`), so a
// turn emitted after a controller relaunch carried a timestamp BEFORE `relaunched_at` and the freshness
// guard (lib/lead-model-switch.js observe/observeSelection: `at <= relaunched_at` -> not_after_relaunch)
// refused a correct continuation as stale. No real elapsed time is involved anywhere here: the injected
// clock is moved forward by 10 s and the fixture's own written record is read back.
test('fixture: stamps an interactive event with the wall clock at emission, never the backdated bootstrap counter', async () => {
  for (const agent of ['claude', 'codex']) {
    let clock = 1_800_000_000_000;
    const vmFixture = makeModelEvidenceFixtureVm({
      agent,
      cliArgs: agent === 'claude' ? ['--resume', FIXTURE_THREAD] : ['resume', FIXTURE_THREAD],
      now: () => clock,
      controlFiles: { [`provider-${FIXTURE_THREAD}.json`]: { thread: FIXTURE_THREAD, marker: FIXTURE_MARKER, initial: 'claude-sonnet-5-1' } },
    });
    await vmFixture.flush();
    const booted = vmFixture.readReceipt(FIXTURE_MARKER);
    const readRecords = () => fs.readFileSync(booted.transcriptPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const initial = readRecords();
    const initialStamps = initial.map((record) => Date.parse(record.timestamp));
    assert.ok(initialStamps.length > 0, `${agent}: the fixture wrote its bootstrap stream`);
    assert.ok(initialStamps.every(Number.isFinite), `${agent}: every bootstrap record carries a parseable timestamp`);
    assert.ok(initialStamps.every((stamp) => stamp <= clock), `${agent}: no bootstrap record is future-dated`);
    // The backdated burst is clamped to the wall clock, so it never REACHES it: only a real emission
    // stamp can sit at the clock.
    assert.ok(initialStamps.every((stamp) => stamp < clock), `${agent}: the backdated burst stays strictly before now`);

    clock += 10_000;
    await vmFixture.send(`CTM_MODEL_EVENT ${JSON.stringify({ seq: 1, kind: 'turn', model: 'claude-opus-5-1', effort: 'high', source: 'transcript:turn', requestedModel: null, outcome: 'completed' })}\n`);

    const after = readRecords();
    const appended = after[after.length - 1];
    assert.equal(appended.timestamp, new Date(clock).toISOString(),
      `${agent}: the interactive record carries the wall clock read at emission`);
    assert.ok(Date.parse(appended.timestamp) > Math.max(...initialStamps),
      `${agent}: and it is later than the whole bootstrap stream`);
    if (agent === 'claude') {
      assert.equal(appended.message?.id, `msg_${FIXTURE_MARKER}_1`, 'the interactive record is this event turn');
    } else {
      assert.equal(appended.payload?.type, 'thread_settings_applied', 'the interactive record is this event settings write');
    }
  }
});

test('VM stopFakeMemdaServer proves group cleanup before clearing only the fake record', async () => {
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());
  await harness.settle(harness.api.stopFakeMemdaServer());
  const info = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  assert.equal(info.fakeMemda, null);
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }]);
});

test('VM stopFakeMemdaServer waits for delayed owned-group disappearance before clearing its record', async () => {
  const harness = makeLifecycleVm({ delayedKillMs: 300 });
  await harness.settle(harness.api.globalSetup());
  let stopped = false;
  const stopping = harness.api.stopFakeMemdaServer().then(() => { stopped = true; });
  await Promise.resolve();
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }]);
  assert.equal(harness.groups.has(8101), true, 'the fake group remains live immediately after SIGTERM');
  assert.notEqual(JSON.parse(harness.files.get('/vm-tmp/ports.json')).fakeMemda, null, 'the fake record remains until group absence is proven');
  await harness.settle(stopping);
  assert.equal(stopped, true, 'stop must settle only after controlled cleanup');
  assert.ok(harness.now() >= 300, 'the VM cannot complete before controlled group disappearance');
  assert.equal(harness.groups.has(8101), false);
  assert.equal(JSON.parse(harness.files.get('/vm-tmp/ports.json')).fakeMemda, null);
});

test('VM malformed ownership metadata is preserved while latest local identities are cleaned', async () => {
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());
  harness.files.set('/vm-tmp/ports.json', '{not-json');
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /ownership record is unreadable/);
  assert.equal(harness.files.get('/vm-tmp/ports.json'), '{not-json');
  assert.deepEqual(harness.signals, [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }]);
});

test('VM ensureFakeMemdaServer cleans its newly spawned fake when post-spawn health fails', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8401] });
  await harness.settle(harness.api.globalSetup());
  await harness.settle(harness.api.stopFakeMemdaServer());
  harness.healthFailures.add(8401);
  await assert.rejects(() => harness.settle(harness.api.ensureFakeMemdaServer(), VM_FAKE_START_DEADLINE_TURNS), /Fake Memda did not start within/);
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }, { pid: -8401, signal: 'SIGTERM' }]);
  assert.equal(harness.groups.has(8401), false, 'the failed ensure child group is proven gone');
});

test('VM emergency cleanup during first fake metadata persistence signals only the captured fake and retains its record', async () => {
  let emitted = false;
  // The exit handler's effect is read at the moment it ran: a real `exit` ends the process, so the
  // signals it emitted are the whole subject here. (In the VM the run continues, and the stranded
  // fake now rides its start deadline and takes the one retry, so later signals belong to that
  // recovery path, not to emergency cleanup.)
  let signalsAtExit = null;
  let harness = null;
  const vm = makeLifecycleVm({
    onWrite: ({ writeCount, fakeProcess }) => {
      if (writeCount === 1 && !emitted) { emitted = true; fakeProcess.emit('exit'); signalsAtExit = harness.signals.slice(); }
    },
  });
  harness = vm;
  await assert.rejects(() => harness.settle(harness.api.globalSetup(), VM_FAKE_START_DEADLINE_TURNS));
  assert.deepEqual(signalsAtExit, [{ pid: -8101, signal: 'SIGTERM' }]);
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'emergency cleanup never claims port-record deletion as proof');
});

test('VM explicit persisted null identities win over stale locals in teardown and emergency cleanup', async () => {
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());
  const current = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  harness.files.set('/vm-tmp/ports.json', JSON.stringify({ ...current, server: null, fakeMemda: null }));
  await harness.settle(harness.api.globalTeardown());
  assert.deepEqual(harness.signals, [], 'teardown honors explicit persisted null values');

  const emergency = makeLifecycleVm();
  await emergency.settle(emergency.api.globalSetup());
  const emergencyInfo = JSON.parse(emergency.files.get('/vm-tmp/ports.json'));
  emergency.files.set('/vm-tmp/ports.json', JSON.stringify({ ...emergencyInfo, server: null, fakeMemda: null }));
  emergency.vmProcess.emit('exit');
  assert.deepEqual(emergency.signals, [], 'emergency cleanup must not fall back to stale local identities after explicit persisted nulls');
});

test('VM ensure cleans a non-listening persisted fake group before replacing it', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8601] });
  await harness.settle(harness.api.globalSetup());
  harness.listeners.delete(46001);
  await harness.settle(harness.api.ensureFakeMemdaServer());
  assert.deepEqual(harness.spawned.map(({ pid }) => pid), [8101, 8102, 8601]);
  assert.deepEqual(harness.signals, [{ pid: -8101, signal: 'SIGTERM' }]);
});

test('VM globalTeardown rejects structurally incomplete or non-object ownership metadata without deleting it', async () => {
  for (const malformed of [{}, { server: null }, [], 17]) {
    const harness = makeLifecycleVm();
    harness.files.set('/vm-tmp/ports.json', JSON.stringify(malformed));
    await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /ownership record is unreadable/);
    assert.equal(harness.files.get('/vm-tmp/ports.json'), JSON.stringify(malformed));
  }
});

test('VM globalTeardown rejects arbitrary metadata dataDir without deleting that target', async () => {
  const harness = makeLifecycleVm();
  const arbitrary = '/not-this-run/do-not-delete';
  harness.files.set('/vm-tmp/ports.json', JSON.stringify({ port: 46000, memdaPort: 46001, server: null, fakeMemda: null, dataDir: arbitrary }));
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /ownership record is unreadable/);
  assert.equal(harness.events.some((event) => event.includes(arbitrary)), false);
});

test('VM unreadable metadata still attempts fake cleanup after unresolved local CTM cleanup', async () => {
  const harness = makeLifecycleVm({ groupsSurviveKill: true });
  await harness.settle(harness.api.globalSetup());
  harness.files.set('/vm-tmp/ports.json', '{broken');
  await assert.rejects(() => harness.settle(harness.api.globalTeardown()), /local process-group cleanup/);
  assert.deepEqual(harness.signals, [
    { pid: -8102, signal: 'SIGTERM' },
    { pid: -8102, signal: 'SIGKILL' },
    { pid: -8101, signal: 'SIGTERM' },
    { pid: -8101, signal: 'SIGKILL' },
  ]);
  assert.equal(harness.files.get('/vm-tmp/ports.json'), '{broken');
});

test('VM restart and ensure reject corrupt dataDir before any new spawn or unrelated path operation', async () => {
  for (const method of ['restartServer', 'ensureFakeMemdaServer']) {
    const harness = makeLifecycleVm();
    const corrupt = '/not-this-run/do-not-touch';
    harness.files.set('/vm-tmp/ports.json', JSON.stringify({ port: 46000, memdaPort: 46001, server: null, fakeMemda: null, dataDir: corrupt }));
    await assert.rejects(() => harness.settle(harness.api[method]()), /ownership record|data directory/);
    assert.deepEqual(harness.spawned, []);
    assert.equal(harness.events.some((event) => event.includes(corrupt)), false);
  }
});

test('VM restart and ensure reject malformed identities and primary ports before signals, spawns, or directory operations', async () => {
  const validRecord = { pid: 8101, start: 'fake-birth', pgid: 8101 };
  const invalidRecords = [false, 0, 'identity', [], { pid: 0, start: 'fake-birth', pgid: 0 }, { pid: 1, start: 'fake-birth', pgid: 1 }, { pid: 7000, start: 'fake-birth', pgid: 7000 }, { pid: 8101, start: '', pgid: 8101 }, { pid: 8101, start: 'fake-birth', pgid: 8102 }];
  const rows = [
    ...invalidRecords.map((server) => ({ server, fakeMemda: validRecord })),
    ...invalidRecords.map((fakeMemda) => ({ server: validRecord, fakeMemda })),
    { server: null, fakeMemda: null, port: 3456, memdaPort: 46001 },
    { server: null, fakeMemda: null, port: 46000, memdaPort: 3457 },
  ];
  for (const row of rows) {
    for (const method of ['restartServer', 'ensureFakeMemdaServer']) {
      const harness = makeLifecycleVm();
      harness.files.set('/vm-tmp/ports.json', JSON.stringify({
        port: 46000,
        memdaPort: 46001,
        dataDir: harness.api.DATA_DIR,
        ...row,
      }));
      await assert.rejects(() => harness.settle(harness.api[method]()), /ownership record|data directory/);
      assert.deepEqual(harness.signals, [], `${method} must not signal malformed metadata`);
      assert.deepEqual(harness.spawned, [], `${method} must not spawn from malformed metadata`);
      assert.equal(harness.events.some((event) => event.startsWith('prepare:')), false, `${method} must not operate on a directory from malformed metadata`);
    }
  }
});


test('numeric allocation alone never authorizes a listener signal', () => {
  if (!devServer._recordOwnedPorts && !devServer._killOwnedPort) {
    assert.equal(devServer._killByPort, undefined, 'numeric listener signaling has no exported fallback');
    return;
  }
  const signals = [];
  const original = devServer._killByPort;
  devServer._killByPort = port => signals.push(port);
  try {
    devServer._recordOwnedPorts([62532]);
    devServer._killOwnedPort(62532);
    assert.deepEqual(signals, [], 'released numeric reservation has no spawned child identity');
  } finally { devServer._killByPort = original; }
});

// ---------------------------------------------------------------------------
// freshServerForFile -- a freshly booted CTM +
// fake Memda pair on a fresh data dir per spec file. These cases drive the REAL harness
// (a real dev server on random ports, ~3-7 s per boot; the run record is seeded pair-free).
// ---------------------------------------------------------------------------
const crypto = require('node:crypto');
const WebSocket = require('ws');

const FILE_A = '/virtual/specs/a.spec.js';
const FILE_B = '/virtual/specs/b.spec.js';

async function withRealHarness(fn, { spare = false } = {}) {
  // Cold-boot semantics are what the cold-boot cases pin; the spare pair is opted into explicitly.
  const savedSpare = process.env.CTM_RENDER_SPARE_PAIR;
  if (spare) delete process.env.CTM_RENDER_SPARE_PAIR; else process.env.CTM_RENDER_SPARE_PAIR = '0';
  process.env[RUN_ID_ENV] = `rl-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  // The hermetic runner preloads tests/env-guard.js into every node child via NODE_OPTIONS; that
  // guard re-points CTM_DATA_DIR at the runner's single fixture dir, which would make every
  // harness server share one database. Real Playwright runs have no such preload, so drop it
  // for the children this test spawns (restored below) -- the data dir must be the harness's own.
  const savedNodeOptions = process.env.NODE_OPTIONS;
  if (savedNodeOptions !== undefined) {
    process.env.NODE_OPTIONS = savedNodeOptions.split(/\s+/).filter((flag) => !/env-guard\.js$/.test(flag)).join(' ');
  }
  try {
    await require('../tests/rendering/helpers/render-run-seed.js').seedRunWithoutPair(); // no throwaway pair boot; see that file
    try {
      await fn();
    } finally {
      await devServer.globalTeardown();
    }
  } finally {
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
    if (savedSpare === undefined) delete process.env.CTM_RENDER_SPARE_PAIR;
    else process.env.CTM_RENDER_SPARE_PAIR = savedSpare;
  }
}

const baseUrl = () => `http://127.0.0.1:${devServer.getServerInfo().port}`;
const logSize = () => fs.statSync(devServer.LOG_FILE).size;
const logSince = (offset) => fs.readFileSync(devServer.LOG_FILE, 'utf8').slice(offset);

const POLL_INTERVAL_MS = 100;

// Polls `read()` until `predicate` holds. Only the condition (or `signal`, a terminal event)
// ends the wait; the sole deadline is the file's hang guard (tools/wait-for.js), never a verdict.
async function pollUntil(read, predicate, what, { signal } = {}) {
  let last;
  try {
    const hit = await waitFor(async () => {
      last = await read();
      return predicate(last) ? { value: last } : null;
    }, { intervalMs: POLL_INTERVAL_MS, label: what, signal });
    return hit.value;
  } catch (error) {
    assert.fail(`${error.message} waiting for ${what}; last=${JSON.stringify(last)}`);
  }
}

async function getJson(pathname) {
  const response = await testFetch(`${baseUrl()}${pathname}`);
  return { ok: response.ok, body: await response.json().catch(() => null) };
}

// Live sessions as the server reports them to a freshly connected client (its first
// session-activity frame, sent once the client has declared its terminal protocol).
async function listSessions() {
  const ws = await openWs(devServer.getServerInfo().port);
  try {
    ws.send({ type: 'client-info', terminalProtocol: 2, assetEpoch: '' });
    const frame = await ws.waitFor((m) => m.type === 'session-activity', 'a session-activity frame');
    return frame.sessions;
  } finally {
    ws.close();
  }
}

// The server's own view of the CTM_SESSION_HOST_PROCESS override (the process title is rewritten,
// so `ps eww` cannot show the environment): the instance manifest's capabilities.
async function sessionHostProcessEnabled() {
  return (await getJson('/api/instance/manifest')).body.capabilities.sessionHostProcess;
}

/** Open a WS, return { send, waitFor(predicate), close }. Collects every frame. */
async function openWs(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { Origin: `http://127.0.0.1:${port}` } });
  const frames = [];
  ws.on('message', (data) => { try { frames.push(JSON.parse(String(data))); } catch { /* expected: non-JSON frame */ } });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  // A closed/errored socket is terminal: every pending frame wait rejects at once with its label.
  const socketDown = new AbortController();
  ws.on('close', (code) => socketDown.abort(new Error(`WebSocket closed (code ${code})`)));
  ws.on('error', (error) => socketDown.abort(error));
  const signal = socketDown.signal;
  return {
    send: (message) => ws.send(JSON.stringify(message)),
    waitFor: (predicate, what) => pollUntil(() => frames.find(predicate), Boolean, what, { signal }),
    close: () => ws.close(),
    // Same as the browser's createSession: declare the terminal protocol epoch, learn the
    // server's required asset epoch from the refusal frame, declare it, then create.
    async createSession(id) {
      const create = { type: 'create', id, cmd: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], cols: 80, rows: 24 };
      ws.send(JSON.stringify({ type: 'client-info', terminalProtocol: 2, assetEpoch: '' }));
      ws.send(JSON.stringify(create));
      const answer = await pollUntil(() => frames.find((m) => (m.type === 'created' && m.id === id) || m.type === 'terminal-protocol-incompatible'),
        Boolean, `session ${id} created or refused`, { signal });
      if (answer.type === 'created') return;
      assert.ok(answer.requiredAssetEpoch, `refusal without asset epoch: ${JSON.stringify(answer)}`);
      ws.send(JSON.stringify({ type: 'client-info', terminalProtocol: 2, assetEpoch: answer.requiredAssetEpoch }));
      ws.send(JSON.stringify(create));
      await pollUntil(() => frames.find((m) => m.type === 'created' && m.id === id), Boolean, `session ${id} created`, { signal });
    },
  };
}

test('freshServerForFile: file B starts with default settings, no providers, A\'s data dir gone; same file is a no-op', async () => {
  await withRealHarness(async () => {
    const first = await devServer.freshServerForFile(FILE_A);
    assert.equal(first.reused, false);
    assert.ok(first.bootMs > 0);
    const infoA = devServer.getServerInfo();
    assert.equal(infoA.fileKey, FILE_A);
    assert.equal(infoA.fileSeq, 1);
    assert.equal(infoA.dataDir, path.join(devServer.DATA_DIR, 'f-1'));
    assert.deepEqual(await devServer.freshServerForFile(FILE_A), { reused: true, bootMs: 0, adopted: false });

    const put = await testFetch(`${baseUrl()}/api/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ui_theme_mode: 'light' }),
    });
    assert.equal(put.ok, true, 'PUT /api/settings');
    const save = await testFetch(`${baseUrl()}/api/setup/save-provider`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'deepseek', model: 'deepseek-local-read-fixture', enabled: true }),
    });
    assert.equal(save.ok, true, 'POST /api/setup/save-provider');
    await pollUntil(() => getJson('/api/models/providers'), (r) => r.ok && r.body.providers.some((p) => p.type === 'deepseek'), 'A\'s provider to be listed');
    assert.equal((await getJson('/api/settings?key=ui_theme_mode')).body.value, 'light');

    const offset = logSize();
    const second = await devServer.freshServerForFile(FILE_B);
    assert.equal(second.reused, false);
    const infoB = devServer.getServerInfo();
    assert.notEqual(infoB.port, infoA.port, 'a fresh file gets a fresh OS-assigned CTM port');
    assert.notEqual(infoB.memdaPort, infoA.memdaPort, 'and a fresh fake Memda port');
    assert.equal((await testFetch(`http://127.0.0.1:${infoB.port}/api/health`)).ok, true, '/api/health answers on the new port');
    assert.equal(infoB.dataDir, path.join(devServer.DATA_DIR, 'f-2'));
    assert.equal(infoB.fileKey, FILE_B);
    assert.equal(fs.existsSync(infoA.dataDir), false, 'A\'s per-file data dir is removed once B is healthy');
    assert.equal(fs.existsSync(infoB.dataDir), true);

    assert.notEqual((await getJson('/api/settings?key=ui_theme_mode')).body.value, 'light', 'A\'s ui_* pref must not survive');
    const providers = await getJson('/api/models/providers');
    assert.deepEqual(providers.body.providers, [], 'A\'s saved provider must not survive in the fake Memda');

    // The per-file dir must not stop the domain-split workers from starting.
    const boot = await pollUntil(() => logSince(offset), (text) => /\[domain-split-boot\] \{/.test(text), 'B\'s [domain-split-boot] line');
    const summary = JSON.parse(boot.match(/\[domain-split-boot\] (\{.*\})/)[1]);
    assert.equal(summary.domains.core.workerStarted, true);
    assert.equal(summary.domains.telemetry.workerStarted, true);

    assert.deepEqual(await devServer.freshServerForFile(FILE_B), { reused: true, bootMs: 0, adopted: false });
  });
});

test('meta-test: the worst polluter (abrupt restart with env overrides, 3 live sessions, fake Memda stopped) cannot leak into the next file', async (t) => {
  await withRealHarness(async () => {
    await devServer.freshServerForFile(FILE_A);
    const ws = await openWs(devServer.getServerInfo().port);
    for (let i = 0; i < 3; i += 1) await ws.createSession(crypto.randomUUID());
    ws.close();
    // One fresh client's FIRST session-activity frame can predate the third session's listing, so
    // wait for a listing that shows all three (as the post-restart wait below does), then assert it.
    const sessionsBeforeAbuse = await pollUntil(
      () => listSessions(),
      (list) => list.length >= 3,
      'file A to list its 3 live sessions before the abuse',
    );
    assert.ok(sessionsBeforeAbuse.length >= 3, 'file A really holds live sessions before the abuse');
    const beforeRestart = devServer.getServerInfo();

    await devServer.stopFakeMemdaServer();
    // This case has no same-port reconnect assertion (its socket is closed above), so it asks
    // for a FRESH held pair. "Fresh" means a newly acquired OS lease -- never a numerical guarantee
    // that the new port differs from the old one -- and the data dir, file identity and requested env
    // are the contract that must survive. No assertion here compares old/new port numbers.
    await devServer.restartServer({
      abrupt: true,
      portPolicy: 'fresh',
      fileKey: FILE_A,
      env: { CTM_SESSION_HOST_PROCESS: '0', CTM_DISABLE_SCHEDULER: '1' },
    });
    const afterRestart = devServer.getServerInfo();
    assert.equal(afterRestart.fileKey, FILE_A, 'restartServer keeps the file identity');
    assert.equal(afterRestart.dataDir, path.join(devServer.DATA_DIR, 'f-1'), 'restartServer keeps the per-file data dir');
    assert.equal(await sessionHostProcessEnabled(), false, 'the override is live in the restarted server');
    assert.equal((await testFetch(`http://127.0.0.1:${afterRestart.port}/api/health`)).ok, true, 'the restarted pair answers /api/health');
    assert.equal((await testFetch(`http://127.0.0.1:${afterRestart.memdaPort}/api/health`)).ok, true, 'the restarted fake Memda answers /api/health');
    assert.notEqual(afterRestart.server.pid, beforeRestart.server.pid, 'the old owned CTM group is replaced by the new pair');
    assert.notEqual(afterRestart.fakeMemda.pid, beforeRestart.fakeMemda.pid, 'the old owned fake Memda group is replaced by the new pair');

    // The restart itself must not lose the journal: the sessions created before the abuse are still
    // the server's own listable sessions (same ids, from the same data store) after the fresh restart.
    // The restore loop publishes them as it runs, so wait for the exact set rather than sampling a
    // half-restored list; the comparison itself is the exact id set, never a count-only check.
    const idsOf = (list) => list.map((s) => s.id).sort();
    const expectedIds = idsOf(sessionsBeforeAbuse);
    const sessionsAfterRestart = await pollUntil(
      () => listSessions(),
      (list) => JSON.stringify(idsOf(list)) === JSON.stringify(expectedIds),
      `file A's pre-restart sessions (${expectedIds.join(', ')}) to be restored`,
    );
    assert.deepEqual(idsOf(sessionsAfterRestart), expectedIds, 'the restarted server still lists the same live sessions from the same data store');

    assert.deepEqual(await devServer.freshServerForFile(FILE_A), { reused: true, bootMs: 0, adopted: false }, 'same file: no respawn, env survives');
    assert.equal(await sessionHostProcessEnabled(), false);

    const fresh = await devServer.freshServerForFile(FILE_B);
    assert.equal(fresh.reused, false);
    // Boot time is load-dependent, so it is reported, not asserted -- the shard budget owns the bound.
    assert.equal(typeof fresh.bootMs, 'number');
    t.diagnostic(`file B fresh pair ready in ${fresh.bootMs} ms`);

    const infoB = devServer.getServerInfo();
    assert.equal(await sessionHostProcessEnabled(), true, 'the override must not survive into file B');
    assert.equal((await testFetch(`http://127.0.0.1:${infoB.memdaPort}/api/health`)).ok, true, 'fake Memda is healthy on its port');
    assert.equal((await listSessions()).length, 0, 'no session from file A resurfaces');
  });
});

// ---------------------------------------------------------------------------
// A "same fileKey" record is PROBED, never trusted.
//
// Playwright recycles the worker at every --repeat-each boundary and after every failed test, and
// the fake Memda self-terminates when its parent dies (its parent-death watch, dev-server.js's
// `_startFakeMemdaServer` spawns it `detached: true`) while the CTM half of the pair has no such
// watch. The next worker's `freshServerForFile(K)` therefore used to reuse a live CTM with a dead
// fake, and CTM's MEMDA_PORT is frozen in its spawn env -- so it kept calling the dead port
// (`memda_unavailable ... ECONNREFUSED`) for the whole file. These cases boot REAL private-port
// pairs through the harness (never 3456/3457) and kill exactly one half through the recorded
// process-group identity.
// ---------------------------------------------------------------------------
const { waitFor: waitForCondition } = require('../../../tools/wait-for');

const FILE_SAME = '/virtual/specs/render-dev-server-same.spec.js';

// A port "refuses" only when a real connect is rejected -- the listener is gone. Never an
// elapsed-time guess: the repo's wait-for helper drives the poll, this only answers the question.
function portRefuses(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const settle = (value) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => settle(false));
    socket.once('error', (error) => settle(error.code === 'ECONNREFUSED'));
  });
}

const healthOk = async (port) => {
  try { return (await testFetch(`http://127.0.0.1:${port}/api/health`)).ok; }
  catch { /* expected: a just-killed or not-yet-rebound port refuses the probe */ return false; }
};

test('a healthy pair is still reused with no respawn', async () => {
  await withRealHarness(async () => {
    const booted = await devServer.freshServerForFile(FILE_SAME);
    assert.equal(booted.reused, false, 'the first call for a file cold-boots');
    const before = devServer.getServerInfo();
    assert.equal(await healthOk(before.port), true);
    assert.equal(await healthOk(before.memdaPort), true);

    const reused = await devServer.freshServerForFile(FILE_SAME);
    assert.deepEqual(reused, { reused: true, bootMs: 0, adopted: false });
    assert.equal(Object.hasOwn(reused, 'fakeRespawned'), false, 'a genuinely healthy fake is never respawned');
    // Field by field: the record round-trips through JSON, so identity is the recorded pid/birth.
    const after = devServer.getServerInfo();
    assert.deepEqual(after.server, before.server, 'the CTM half is untouched');
    assert.deepEqual(after.fakeMemda, before.fakeMemda, 'the fake half is untouched');
    assert.equal(devServer._processStart(after.fakeMemda.pid), after.fakeMemda.start);
  });
});

test('a same-fileKey record whose fake Memda died respawns the fake on the SAME port', async () => {
  await withRealHarness(async () => {
    await devServer.freshServerForFile(FILE_SAME);
    const before = devServer.getServerInfo();
    assert.equal(before.fakeMemda.pgid, before.fakeMemda.pid, 'the fake is its own process group');
    assert.equal(await healthOk(before.memdaPort), true, 'the fake is healthy before the kill');

    // Kill ONLY the fake's process group: the CTM half must stay live, because serving that live CTM
    // across the fake's death is the whole point of the fix.
    assert.equal(devServer._signalRecordedProcess(before.fakeMemda, 'SIGTERM'), true);
    await waitForCondition(() => portRefuses(before.memdaPort), {
      label: `fake Memda port ${before.memdaPort} to refuse connections`,
    });
    assert.equal(await healthOk(before.memdaPort), false, 'the killed fake no longer answers /api/health');
    assert.equal(devServer._processStart(before.server.pid), before.server.start, 'the CTM half is still the recorded birth');

    const reused = await devServer.freshServerForFile(FILE_SAME);
    assert.equal(reused.reused, true, 'the live CTM is kept: this is a reuse, not a cold boot');
    assert.equal(reused.fakeRespawned, true, 'the dead fake half is respawned');

    const after = devServer.getServerInfo();
    assert.equal(after.port, before.port, 'the CTM half keeps its port');
    assert.equal(after.memdaPort, before.memdaPort,
      'the replacement fake must rebind the SAME port: the live CTM has it frozen in MEMDA_PORT');
    assert.notEqual(after.fakeMemda.pid, before.fakeMemda.pid, 'the port file records the new fake identity');
    assert.equal(devServer._processStart(after.fakeMemda.pid), after.fakeMemda.start);
    assert.equal(await healthOk(after.memdaPort), true, 'the respawned fake answers /api/health');
    assert.equal(await healthOk(after.port), true, 'and the CTM half still does');
  });
});

test('a same-fileKey record whose CTM died cold-boots a healthy new pair', async () => {
  await withRealHarness(async () => {
    await devServer.freshServerForFile(FILE_SAME);
    const before = devServer.getServerInfo();

    assert.equal(devServer._signalRecordedProcess(before.server, 'SIGTERM'), true);
    await waitForCondition(() => portRefuses(before.port), {
      label: `CTM port ${before.port} to refuse connections`,
    });
    // A SIGTERM'd CTM is a zombie/exiting process: its PID can still resolve to a birth stamp until the
    // kernel reaps it, so the birth check ALONE is not liveness. This is exactly why _childIsHealthy
    // ANDs the recorded birth with a real /api/health answer -- the listener is the decisive fact here.
    assert.equal(await healthOk(before.port), false, 'the killed CTM half no longer answers /api/health');
    assert.equal(await healthOk(before.memdaPort), true, 'its fake Memda half is still alive');

    const fresh = await devServer.freshServerForFile(FILE_SAME);
    assert.notEqual(fresh.reused, true, 'a dead CTM half can never be reported as a reuse');

    const after = devServer.getServerInfo();
    assert.equal(after.fileKey, FILE_SAME);
    assert.notEqual(after.server.pid, before.server.pid, 'a new CTM process group');
    assert.equal(devServer._processStart(after.server.pid), after.server.start);
    assert.equal(await healthOk(after.port), true, 'the new CTM answers /api/health');
    assert.equal(await healthOk(after.memdaPort), true, 'and so does its fake Memda');
  });
});

// Pair reuse is decided by OWNERSHIP, not by timing. The render lane runs workers:1 and the port
// file outlives every worker recycle, so the fake of a recycled worker's pair is doomed even while its
// listener still answers /api/health: its parent-death watch fires on the next poll, and the CTM half --
// whose MEMDA_PORT was frozen at spawn -- is then left calling a dead port for the rest of the test.
// Here the pair is perfectly healthy in every probed respect; only the live parent is foreign, and the
// reuse must still replace the fake, on the SAME port the warm CTM depends on.
test('a healthy pair whose fake is parented by a foreign (recycled) worker respawns the fake', async () => {
  await withRealHarness(async () => {
    await devServer.freshServerForFile(FILE_SAME);
    const before = devServer.getServerInfo();
    assert.equal(await healthOk(before.memdaPort), true, 'the fake answers /api/health: a doomed fake is not a dead one');
    assert.equal(devServer._ppidOf(before.fakeMemda.pid), process.pid, 'unstubbed, THIS process is the fake\'s live parent');
    assert.equal(devServer._fakeIsOwned(before.fakeMemda), true, 'so the pair is owned and reusable');

    const realPpidOf = devServer._ppidOf;
    devServer._ppidOf = () => process.pid + 1; // a worker that has already exited
    try {
      assert.equal(devServer._fakeIsOwned(before.fakeMemda), false, 'a foreign parent is not an owner');
      const reused = await devServer.freshServerForFile(FILE_SAME);
      assert.equal(reused.reused, true, 'the live CTM half is still kept: this is a reuse, not a cold boot');
      assert.equal(reused.fakeRespawned, true, 'an unowned fake is replaced even though it answers /api/health');

      const after = devServer.getServerInfo();
      assert.equal(after.port, before.port, 'the CTM half keeps its port');
      assert.equal(after.memdaPort, before.memdaPort, 'and its frozen MEMDA_PORT');
      assert.notEqual(after.fakeMemda.pid, before.fakeMemda.pid, 'the port file records the replacement fake');
      assert.equal(devServer._processStart(after.fakeMemda.pid), after.fakeMemda.start);
      assert.equal(await healthOk(after.memdaPort), true, 'the respawned fake answers /api/health');
      assert.equal(await healthOk(after.port), true, 'and the CTM half still does');
    } finally {
      devServer._ppidOf = realPpidOf;
    }
  });
});

// After a group is dead its ephemeral port may already belong to another process's outbound
// socket; only a surviving LISTENER on it means our kill failed.
async function recordedChild() {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
  const record = devServer._recordProcess(child);
  assert.ok(record?.start, 'recorded child identity');
  return { child, record };
}

test('_stopPairAndWaitPorts does not throw when a dead group\'s port is immediately re-taken by an unrelated outbound socket', async () => {
  const peer = net.createServer();
  await new Promise((resolve) => peer.listen(0, '127.0.0.1', resolve));
  const { record: server } = await recordedChild();
  const { record: fake } = await recordedChild();
  const reserved = net.createServer();
  await new Promise((resolve) => reserved.listen(0, '127.0.0.1', resolve));
  const port = reserved.address().port;
  const memda = net.createServer();
  await new Promise((resolve) => memda.listen(0, '127.0.0.1', resolve));
  const memdaPort = memda.address().port;
  await new Promise((resolve) => memda.close(resolve));
  await new Promise((resolve) => reserved.close(resolve));
  // The kernel hands the freed number to an outbound connection (no LISTEN socket on it).
  const outbound = net.connect({ port: peer.address().port, host: '127.0.0.1', localPort: port });
  await new Promise((resolve, reject) => { outbound.once('connect', resolve); outbound.once('error', reject); });
  try {
    await devServer._stopPairAndWaitPorts({ server, fakeMemda: fake, port, memdaPort, what: 'identity-test' });
  } finally {
    outbound.destroy();
    await new Promise((resolve) => peer.close(resolve));
  }
});

test('_stopPairAndWaitPorts throws while a LISTENER still holds the port', async () => {
  const { record: server } = await recordedChild();
  const { record: fake } = await recordedChild();
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  const port = holder.address().port;
  try {
    await assert.rejects(
      devServer._stopPairAndWaitPorts({ server, fakeMemda: fake, port, memdaPort: port + 1, what: 'identity-test' }),
      /ports remain occupied after identity-test cleanup/,
    );
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
});

test('_validateServerInfo accepts f-<n> child dirs of the run dir and rejects anything else', () => {
  process.env[RUN_ID_ENV] = `rl-validate-${process.pid}`;
  const runDir = devServer.DATA_DIR;
  const base = { port: 46000, memdaPort: 46001, server: null, fakeMemda: null };
  const ok = (extra) => devServer._validateServerInfo({ ...base, ...extra });
  assert.doesNotThrow(() => ok({ dataDir: runDir }));
  assert.doesNotThrow(() => ok({ dataDir: path.join(runDir, 'f-3'), fileKey: '/a.spec.js', fileSeq: 3 }));
  assert.doesNotThrow(() => ok({ dataDir: runDir, fileKey: null, fileSeq: 0 }));
  for (const dataDir of [path.join(runDir, '..', 'x'), path.join(runDir, '..', 'x', 'f-1'), path.join(runDir, 'g-1'), path.join(runDir, 'f-1', 'f-2'), path.join(runDir, 'f-x'), path.join(path.dirname(runDir), 'other', 'f-1')]) {
    assert.throws(() => ok({ dataDir }), /invalid structure or data directory/, dataDir);
  }
  for (const extra of [{ fileKey: '' }, { fileKey: 7 }, { fileSeq: -1 }, { fileSeq: 1.5 }, { fileSeq: '2' }]) {
    assert.throws(() => ok({ dataDir: runDir, ...extra }), /invalid structure or data directory/, JSON.stringify(extra));
  }
});

// ---------------------------------------------------------------------------
// One spare CTM + fake Memda pair booted ahead of the next spec file. These
// cases are about lifecycle ORDERING (cold boot vs. adoption, record swaps, health probes, ownership
// and cleanup), not about native boot cost, so they drive the makeLifecycleVm harness above and its
// virtual clock; the cases above still boot the real harness end to end.
// ---------------------------------------------------------------------------
const FILE_C = '/virtual/specs/c.spec.js';

// The "[render-test] Fresh server ..." line goes to console.log (the harness's stdout), not the server log file.
async function captureConsoleLog(fn) {
  const real = console.log;
  const lines = [];
  console.log = (...a) => { lines.push(a.join(' ')); };
  try { await fn(); } finally { console.log = real; }
  return lines;
}

test('three files: file 1 cold-boots, files 2 and 3 adopt the spare (distinct dirs and pgids); teardown leaves no spare group alive', async () => {
  const harness = makeLifecycleVm({ spawnPids: Array.from({ length: 30 }, (_, i) => 8101 + i) });
  await harness.settle(harness.api.globalSetup());

  const first = await vmRun(harness, harness.api.freshServerForFile(FILE_A));
  const seen = [harness.api.getServerInfo()];
  // The switch-over to a READY spare: the adopting call must find the pair of the file about
  // to start already booted and healthy, so it adopts instead of cold-booting.
  await vmWaitFor(harness, () => vmHealthySpareFor(harness, 2), 'the f-2 spare to become healthy before adoption');
  const spareBeforeB = harness.api.getServerInfo().spare;
  const markB = harness.events.length;
  const second = await vmRun(harness, harness.api.freshServerForFile(FILE_B));
  const eventsB = harness.events.slice(markB);
  seen.push(harness.api.getServerInfo());
  await vmWaitFor(harness, () => vmHealthySpareFor(harness, 3), 'the f-3 spare to become healthy before adoption');
  const spareBeforeC = harness.api.getServerInfo().spare;
  const markC = harness.events.length;
  const third = await vmRun(harness, harness.api.freshServerForFile(FILE_C));
  const eventsC = harness.events.slice(markC);
  seen.push(harness.api.getServerInfo());

  assert.deepEqual([first.reused, first.adopted], [false, false], 'nothing precedes file 1: a cold boot');
  for (const adoptedRun of [second, third]) {
    assert.equal(adoptedRun.reused, false);
    assert.equal(adoptedRun.adopted, true, 'the spare booted during the previous file is adopted');
    // The spare's boot is already paid for, so the switch-over spends strictly less virtual boot time
    // than the cold boot (this replaces the native wall-clock `< 1000 ms` bound).
    assert.ok(adoptedRun.bootMs < first.bootMs, `adopted switch-over took ${adoptedRun.bootMs} ms of virtual boot time, cold boot ${first.bootMs} ms`);
  }
  assert.deepEqual(seen.map((i) => path.basename(i.dataDir)), ['f-1', 'f-2', 'f-3']);
  assert.equal(new Set(seen.map((i) => i.server.pgid)).size, 3, 'a distinct CTM process group per file');
  assert.equal(new Set(seen.map((i) => i.fakeMemda.pgid)).size, 3, 'a distinct fake Memda process group per file');
  assert.equal(new Set(seen.flatMap((i) => [i.port, i.memdaPort])).size, 6, 'six distinct VM-assigned ports');
  // Adoption is the record swap onto the ALREADY BOOTED spare, and the adopting call re-probes both
  // listeners of that pair (the VM health event carries the probed port and the answering pid) instead
  // of the native HTTP fetch this replaces.
  for (const [adopted, preAdoptionSpare, callEvents] of [[seen[1], spareBeforeB, eventsB], [seen[2], spareBeforeC, eventsC]]) {
    assert.deepEqual(adopted.server, preAdoptionSpare.server, 'the adopted CTM is the spare CTM booted earlier');
    assert.deepEqual(adopted.fakeMemda, preAdoptionSpare.fakeMemda, 'the adopted fake Memda is the spare fake booted earlier');
    for (const [port, record] of [[adopted.port, adopted.server], [adopted.memdaPort, adopted.fakeMemda]]) {
      assert.ok(callEvents.includes(`health:${port}:${record.pid}`), `the adopted pair answers /api/health on ${port}`);
    }
  }
  // Same file: a no-op. Compared field by field -- the result object comes from the VM realm, so
  // deepEqual would compare (and fail on) its prototype rather than its fields.
  assert.deepEqual({ ...await vmRun(harness, harness.api.freshServerForFile(FILE_C)) }, { reused: true, bootMs: 0, adopted: false });

  const log = harness.events.filter((event) => event.startsWith('log:')).map((event) => event.slice(4)).join('\n');
  // The spare's pair is recorded in the port file from its first spawn: lets teardown find it.
  await vmWaitFor(harness, () => vmHealthySpareFor(harness, 4), 'the f-4 spare to become healthy');
  const lastSpare = harness.api.getServerInfo().spare;
  assert.equal(lastSpare.fileSeq, 4);
  assert.equal(path.basename(lastSpare.dataDir), 'f-4');
  assert.notEqual(lastSpare.server.pgid, harness.api.getServerInfo().server.pgid);
  assert.equal(harness.api._processStart(lastSpare.server.pid), lastSpare.server.start, 'spare CTM is alive while file 3 runs');
  assert.match(log, /\[render-test\] Fresh server for c\.spec\.js on port \d+ \(pgid \d+\) in \d+ ms \(adopted spare: yes\)/);
  assert.match(log, /\[render-test\] Fresh server for a\.spec\.js on port \d+ \(pgid \d+\) in \d+ ms \(adopted spare: no\)/);

  await harness.settle(harness.api.globalTeardown());
  for (const record of [lastSpare.server, lastSpare.fakeMemda]) {
    assert.ok(harness.signals.some((signal) => signal.pid === -record.pgid), `globalTeardown signalled the spare group ${record.pgid}`);
  }
  for (const record of [lastSpare.server, lastSpare.fakeMemda, ...seen.flatMap((info) => [info.server, info.fakeMemda])]) {
    assert.equal(harness.groups.has(record.pgid), false, `no synthetic process group ${record.pgid} survives globalTeardown`);
  }
});

test('CTM_RENDER_SPARE_PAIR=0: today\'s log line (no adopted-spare suffix), adopted is false, no spare is ever booted', async () => {
  const harness = makeLifecycleVm({
    spawnPids: Array.from({ length: 30 }, (_, i) => 8101 + i),
    ambientEnv: { CTM_RENDER_SPARE_PAIR: '0' },
  });
  await harness.settle(harness.api.globalSetup());
  const first = await vmRun(harness, harness.api.freshServerForFile(FILE_A));
  const second = await vmRun(harness, harness.api.freshServerForFile(FILE_B));

  assert.equal(first.adopted, false);
  assert.equal(second.adopted, false);
  const lines = harness.events.filter((event) => event.startsWith('log:')).map((event) => event.slice(4)).filter((line) => /\[render-test\] Fresh server for /.test(line));
  assert.equal(lines.length, 2, lines.join('\n'));
  for (const line of lines) assert.match(line, /^\[render-test\] Fresh server for [abc]\.spec\.js on port \d+ \(pgid \d+\) in \d+ ms$/);
  const info = harness.api.getServerInfo();
  assert.equal(info.spare ?? null, null);
  assert.equal(info.spareError ?? null, null);
  // No spare is ever booted: exactly one pair per file plus globalSetup's. The fake fs always answers
  // existsSync true, so the absence of the spare is proven by the captured boot events (no spawn and no
  // prepare for the f-3 dir the spare would use) rather than an fs probe.
  assert.equal(harness.events.filter((event) => event === 'spawn:ctm').length, 3, 'globalSetup plus one cold boot per file');
  assert.equal(harness.events.filter((event) => event === 'spawn:fake').length, 3);
  assert.equal(harness.spawned.length, 6);
  const spareDir = path.join(harness.api.DATA_DIR, 'f-3');
  assert.equal(
    harness.events.some((event) => event.startsWith('prepare:') && (event === `prepare:${spareDir}` || event.startsWith(`prepare:${spareDir}${path.sep}`))),
    false,
    'no f-3 spare dir is ever prepared',
  );
});

test('restartServer leaves the spare untouched; a spare killed before adoption falls back to a cold boot and records spareError', async () => {
  const harness = makeLifecycleVm({ spawnPids: Array.from({ length: 30 }, (_, i) => 8101 + i) });
  await harness.settle(harness.api.globalSetup());
  await vmRun(harness, harness.api.freshServerForFile(FILE_A));
  await vmWaitFor(harness, () => vmHealthySpareFor(harness, 2), 'the f-2 spare to become healthy');
  const spare = harness.api.getServerInfo().spare;

  await harness.settle(harness.api.restartServer({ env: { CTM_DISABLE_SCHEDULER: '1' } }));
  const afterRestart = harness.api.getServerInfo();
  assert.deepEqual(afterRestart.spare, spare, 'restartServer must not touch the spare');
  assert.equal(harness.api._processStart(spare.server.pid), spare.server.start, 'spare CTM still alive after a live restart');
  assert.equal(
    harness.signals.some((signal) => Math.abs(signal.pid) === spare.server.pgid || Math.abs(signal.pid) === spare.fakeMemda.pgid),
    false,
    'the live restart never signalled the spare pair',
  );

  // Emulate an out-of-band kill of the whole spare pair through the VM's process model (never a native
  // child and never process.kill): the groups vanish and the recorded births stop verifying.
  harness.vmProcess.kill(-spare.server.pgid, 'SIGKILL');
  harness.vmProcess.kill(-spare.fakeMemda.pgid, 'SIGKILL');
  await vmWaitFor(harness, () => !harness.groups.has(spare.server.pgid) && !harness.groups.has(spare.fakeMemda.pgid), 'the killed spare groups to vanish');
  assert.equal(harness.api._processStart(spare.server.pid), null, 'the killed spare birth no longer verifies');

  const mark = harness.events.length;
  const second = await vmRun(harness, harness.api.freshServerForFile(FILE_B));
  assert.equal(second.adopted, false, 'a dead spare is never adopted');
  const info = harness.api.getServerInfo();
  assert.equal(info.fileKey, FILE_B);
  assert.equal(path.basename(info.dataDir), 'f-2');
  // File B cold-boots its OWN pair on f-2 and that pair answers /api/health (the VM health event for
  // the new pair replaces the native fetch); it is never the dead spare's process ids.
  const eventsAfterKill = harness.events.slice(mark);
  for (const [port, record] of [[info.port, info.server], [info.memdaPort, info.fakeMemda]]) {
    assert.ok(eventsAfterKill.includes(`health:${port}:${record.pid}`), `the cold-booted pair answers /api/health on ${port}`);
  }
  assert.match(info.spareError?.message || '', /not adoptable/);
  assert.notEqual(info.server.pid, spare.server.pid);
  assert.notEqual(info.fakeMemda.pid, spare.fakeMemda.pid);
});

// ---------------------------------------------------------------------------
// A fresh-server port collision is retried on a new pair; a foreign listener on an
// ABANDONED port is not a failure. No real server is spawned: _spawnRenderPair is stubbed.
// ---------------------------------------------------------------------------
async function withStubbedFreshServer(spawnStub, fn) {
  const savedSpare = process.env.CTM_RENDER_SPARE_PAIR;
  process.env.CTM_RENDER_SPARE_PAIR = '0'; // these cases count _spawnRenderPair calls: no background spare
  process.env[RUN_ID_ENV] = `collide-${process.pid}-${require('node:crypto').randomBytes(3).toString('hex')}`;
  const runDir = devServer.DATA_DIR;
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(devServer.PORT_FILE, JSON.stringify({
    port: 45101, memdaPort: 45102, dataDir: runDir, serverRoot: null, server: null, fakeMemda: null, fileKey: 'old', fileSeq: 0,
  }));
  const realSpawn = devServer._spawnRenderPair;
  const realReap = devServer.reapSessionHostsForDataDir;
  const calls = [];
  const logs = [];
  const realError = console.error;
  devServer._spawnRenderPair = async (args) => {
    calls.push(args);
    await spawnStub(args, calls.length);
    fs.writeFileSync(devServer.PORT_FILE, JSON.stringify({
      port: args.port, memdaPort: args.memdaPort, serverRoot: args.selected.root, server: null, fakeMemda: null, ...args.record,
    }));
  };
  console.error = (...a) => { logs.push(a.join(' ')); };
  try {
    await fn({ calls, logs });
  } finally {
    console.error = realError;
    if (savedSpare === undefined) delete process.env.CTM_RENDER_SPARE_PAIR; else process.env.CTM_RENDER_SPARE_PAIR = savedSpare;
    devServer._spawnRenderPair = realSpawn;
    devServer.reapSessionHostsForDataDir = realReap;
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(devServer.PORT_FILE, { force: true });
  }
}

test('a fresh-server attempt whose fake Memda dies of EADDRINUSE is retried on a new pair', async () => {
  await withStubbedFreshServer(async ({ memdaPort }, n) => {
    if (n === 1) throw new Error(`Fresh server exited early with code 1. stderr:\nError: listen EADDRINUSE: address already in use 127.0.0.1:${memdaPort}`);
  }, async ({ calls, logs }) => {
    const result = await devServer.freshServerForFile('/virtual/specs/c.spec.js');
    assert.equal(result.reused, false);
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].port, calls[1].port);
    assert.ok(logs.some((l) => l.includes(`[render-test] fresh-server port pair ${calls[0].port}/${calls[0].memdaPort} collided (`) && l.includes('retrying with a new pair')), logs.join('\n'));
    assert.equal(devServer.getServerInfo().port, calls[1].port, 'the port file ends with the SECOND pair');
    assert.equal(devServer.getServerInfo().fileKey, '/virtual/specs/c.spec.js');
  });
});

test('a fresh-server attempt whose CTM FATALs on EADDRINUSE is retried on a new pair', async () => {
  await withStubbedFreshServer(async ({ port }, n) => {
    if (n === 1) throw new Error(`Fresh server exited early with code 1. stderr:\n[FATAL] primary listener 127.0.0.1:${port}: EADDRINUSE after 5 attempts`);
  }, async ({ calls, logs }) => {
    await devServer.freshServerForFile('/virtual/specs/c.spec.js');
    assert.equal(calls.length, 2);
    assert.ok(logs.some((l) => l.includes('collided') && l.includes('retrying with a new pair')), logs.join('\n'));
    assert.equal(devServer.getServerInfo().port, calls[1].port);
  });
});

test('a non-collision early exit is not retried', async () => {
  await withStubbedFreshServer(async () => {
    throw new Error('Fresh server exited early with code 1. stderr:\nSyntaxError: Unexpected token');
  }, async ({ calls }) => {
    await assert.rejects(devServer.freshServerForFile('/virtual/specs/c.spec.js'), /SyntaxError/);
    assert.equal(calls.length, 1);
  });
});

test('_stopPairAndWaitPorts tolerates a foreign listener on an abandoned pair but not on a rebound one', async () => {
  const holder = net.createServer();
  await new Promise((resolve) => holder.listen(0, '127.0.0.1', resolve));
  const heldPort = holder.address().port;
  const realListeners = devServer._listenerPids;
  const logs = [];
  const realError = console.error;
  devServer._listenerPids = (p) => (p === heldPort ? ['99999'] : []);
  console.error = (...a) => { logs.push(a.join(' ')); };
  try {
    await devServer._stopPairAndWaitPorts({ server: null, fakeMemda: null, port: heldPort, memdaPort: heldPort + 1, what: 'fresh-server', rebinds: false });
    assert.ok(logs.some((l) => new RegExp(`port ${heldPort} is now held by foreign pid 99999 after fresh-server cleanup; the pair is abandoned, continuing`).test(l)), logs.join('\n'));
    await assert.rejects(
      devServer._stopPairAndWaitPorts({ server: null, fakeMemda: null, port: heldPort, memdaPort: heldPort + 1, what: 'restart', rebinds: true }),
      /ports remain occupied/,
    );
  } finally {
    console.error = realError;
    devServer._listenerPids = realListeners;
    await new Promise((resolve) => holder.close(resolve));
  }
});

// The render lane's fake Memda must answer the legacy-inventory purge route the real Memda serves
// (packages/agent/http/chat-api.js purge/legacy-inventory); otherwise CTM's legacy-migration status 404s in every spec.
test('fake Memda serves the empty legacy purge inventory for POST and still 404s GET', async (t) => {
  const http = require('node:http');
  const request = (port, method, urlPath, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port: p } = srv.address(); srv.close(() => resolve(p)); });
  });
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'tests', 'rendering', 'helpers', 'fake-memda-server.js')], {
    env: { ...process.env, MEMDA_PORT: String(port), CTM_FAKE_MEMDA_NO_PARENT_WATCH: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => { child.kill('SIGTERM'); });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`fake Memda exited early (${code})`)));
    child.stdout.on('data', (chunk) => { if (String(chunk).includes('listening')) { child.removeAllListeners('exit'); resolve(); } });
  });
  const route = '/api/memda/conversations/_migration/purge/legacy-inventory';

  const ok = await request(port, 'POST', route, { materializer: 'ctm' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.summary.families, 0);
  assert.equal(ok.body.data.summary.ambiguousItems, 0);
  assert.deepEqual(ok.body.data.families, []);
  assert.equal(typeof ok.body.data.digest, 'string');
  assert.equal((await request(port, 'POST', route, {})).status, 400);
  assert.equal((await request(port, 'GET', route)).status, 404);
});

test('freshServerBudgetMs outlives the harness boot timeout and follows CTM_RENDER_SERVER_START_TIMEOUT_MS', () => {
  const modPath = require.resolve('../tests/rendering/helpers/dev-server.js');
  const prior = process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS;
  const budgetFor = (value) => {
    process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS = value;
    delete require.cache[modPath];
    const fresh = require('../tests/rendering/helpers/dev-server.js');
    return { budget: fresh.freshServerBudgetMs(), start: fresh.SERVER_START_TIMEOUT_MS };
  };
  try {
    const a = budgetFor('30000');
    const b = budgetFor('90000');
    for (const r of [a, b]) {
      assert.ok(Number.isFinite(r.budget));
      assert.ok(r.budget > r.start);
    }
    assert.equal(a.start, 30000);
    assert.equal(b.start, 90000);
    assert.ok(b.budget > a.budget);
  } finally {
    if (prior === undefined) delete process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS;
    else process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS = prior;
    delete require.cache[modPath];
  }
});

// restartServer holds its port pair from the kill to each child's own spawn, so another
// render harness's OS-assigned ephemeral port cannot land on it mid-restart.
function _bindProbe(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', (error) => resolve({ ok: false, code: error.code }));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve({ ok: true })));
  });
}

// The API needs both numbers before its own binds. Ask the sanctioned lease-first allocator for
// each independently; it retains its documented ephemeral fallback if leases are unavailable.
// This helper does not probe or assume adjacency. A lease holds ONE port: the 2nd number is unowned.
async function _twoLeasedPorts() {
  return [await pickPortNumber(), await pickPortNumber()];
}
const _heldByThisProcess = (port) => devServer._listenerPids(port).includes(String(process.pid)); // OUR listener, never bindability

test('_stopPairAndWaitPorts({ rebinds: true }) returns held reservations on both ports', async () => {
  const [port, memdaPort] = await _twoLeasedPorts();
  const held = await devServer._stopPairAndWaitPorts({ server: null, fakeMemda: null, port, memdaPort, what: 'restart', rebinds: true })
    .catch((error) => { assert.match(error.message, /Render-harness ports remain occupied after restart cleanup \(port \d+, listener pid \d+\)/); return null; });
    if (!held) return; // a foreign process held the unowned 2nd number: the documented error, asserted above
  try {
    assert.equal((await _bindProbe(port)).code, 'EADDRINUSE', 'CTM port held after return');
    assert.equal((await _bindProbe(memdaPort)).code, 'EADDRINUSE', 'Memda port held after return');
    assert.deepEqual([port, memdaPort].map(_heldByThisProcess), [true, true], 'both listeners are this harness process');
    await held.closeMemda();
    assert.deepEqual([port, memdaPort].map(_heldByThisProcess), [true, false], 'closeMemda releases only the Memda port');
  } finally {
    await held.closeAll();
  }
  assert.deepEqual([port, memdaPort].map(_heldByThisProcess), [false, false], 'closeAll releases both');
});

test('a held reservation resets client connections and its close() still resolves promptly', async () => {
  const [port] = await _twoLeasedPorts();
  const reservation = await devServer._reservePort(port);
  const within = (promise, ms, what) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
  const client = new net.Socket();
  const ended = new Promise((resolve) => { client.once('close', resolve); client.once('error', () => {}); });
  client.connect(port, '127.0.0.1');
  try {
    await within(ended, hangGuardMsFor(), 'client connection to the reservation');
    await within(reservation.close(), hangGuardMsFor(), 'reservation close()');
  } finally {
    client.destroy();
  }
  assert.equal(_heldByThisProcess(port), false, 'the reservation is gone once close() resolves');
});

test('a foreign listener for the whole budget keeps the occupied-ports error and leaks nothing', async () => {
  const [port, memdaPort] = await _twoLeasedPorts();
  const realPids = devServer._listenerPids;
  devServer._listenerPids = (p) => (p === memdaPort ? ['4260'] : []);
  try {
    await assert.rejects(
      devServer._stopPairAndWaitPorts({ server: null, fakeMemda: null, port, memdaPort, what: 'restart', rebinds: true }),
      new RegExp(`Render-harness ports remain occupied after restart cleanup \\(port ${memdaPort}, listener pid 4260\\)`),
    );
  } finally {
    devServer._listenerPids = realPids;
  }
  assert.equal(_heldByThisProcess(port), false, 'the already-held CTM port is released on failure');
});

test('an unbindable port with no listener is not held and is not an error', async () => {
  const [port] = await _twoLeasedPorts();
  const foreign = net.createServer();
  const memdaPort = await new Promise((resolve, reject) => foreign.once('error', reject).listen(0, '127.0.0.1', () => resolve(foreign.address().port))); // ours, held all case
  const realPids = devServer._listenerPids;
  devServer._listenerPids = () => [];
  try {
    const held = await devServer._stopPairAndWaitPorts({ server: null, fakeMemda: null, port, memdaPort, what: 'restart', rebinds: true });
    await held.closeAll();
    assert.equal(_heldByThisProcess(port), false, 'the CTM port the harness held is released');
  } finally {
    devServer._listenerPids = realPids;
    await new Promise((resolve) => foreign.close(resolve));
  }
});

test('rebinds: false returns null and holds nothing', async () => {
  const [port, memdaPort] = await _twoLeasedPorts();
  const result = await devServer._stopPairAndWaitPorts({ server: null, fakeMemda: null, port, memdaPort, what: 'fresh-server', rebinds: false });
  assert.equal(result, null);
  // Bindability is not asserted: under load the kernel may hand an ephemeral port to an unrelated
  // outbound socket, which the harness tolerates. Only a listener held by this process is a failure.
  for (const p of [port, memdaPort]) assert.equal(devServer._listenerPids(p).includes(String(process.pid)), false, `the harness holds no listener on ${p}`);
});

test('VM restartServer holds the pair after the kill, releases Memda before the fake spawns and CTM after fake health before the CTM spawn', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8103, 8104] });
  await harness.settle(harness.api.globalSetup());
  const mark = harness.events.length;
  await harness.settle(harness.api.restartServer());
  const ev = harness.events.slice(mark);
  const idx = (needle, from = 0) => ev.indexOf(needle, from);
  const reserveCtm = idx('reserve:46000');
  const reserveMemda = idx('reserve:46001');
  const fakeSpawn = idx('spawn:fake');
  const ctmSpawn = idx('spawn:ctm');
  const fakeHealth = ev.findIndex((e) => e.startsWith('health:46001:8103'));
  const memdaRelease = idx('close:46001');
  const ctmRelease = idx('close:46000');
  assert.ok(reserveCtm >= 0 && reserveMemda >= 0, 'restart re-reserves both ports');
  assert.ok(reserveCtm < fakeSpawn && reserveMemda < fakeSpawn, 'both held before any child spawns');
  assert.ok(memdaRelease > reserveMemda && memdaRelease < fakeSpawn, 'Memda released immediately before the fake spawns');
  assert.ok(fakeSpawn < fakeHealth, 'fake healthy while CTM stays held');
  assert.ok(fakeHealth < ctmRelease, 'CTM held until the fake is healthy');
  assert.ok(ctmRelease < ctmSpawn, 'CTM released immediately before the CTM spawn');
});

test('VM restartServer closes both held reservations when the fake never becomes healthy (no leak)', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8103, 8104] });
  await harness.settle(harness.api.globalSetup());
  harness.healthFailures.add(8103);
  const mark = harness.events.length;
  // The fake's start deadline is now the CTM child's (60 s by default), so this deadline ride
  // needs the matching virtual-turn budget; the behavior under test is unchanged.
  await assert.rejects(() => harness.settle(harness.api.restartServer(), VM_FAKE_START_DEADLINE_TURNS));
  const ev = harness.events.slice(mark);
  assert.ok(ev.includes('reserve:46000') && ev.includes('close:46000'), 'CTM reservation released after the failure');
  assert.ok(ev.includes('reserve:46001') && ev.includes('close:46001'), 'Memda reservation released');
  assert.equal(ev.includes('spawn:ctm'), false);
});

// ---------------------------------------------------------------------------
// Restart port policy. The VM fixture's port-0 allocator always answers 46000, so a FRESH
// restart's numerical pair is chosen by overriding the api's own reserve allocator with HELD fixture
// leases -- this is a fixture-selected pair, not a claim about how the OS allocates numbers.
// ---------------------------------------------------------------------------
const VM_PAIR_A = [46100, 46101];
const VM_PAIR_B = [46200, 46201];
const VM_PAIR_C = [46300, 46301];

// Install a fixture-selected api._reserveFreePortPair. Each call consumes the next pair and takes a
// REAL VM lease on each port (the helper's own `_reservePort`, which pushes `reserve:<port>` on listen
// and `close:<port>` when the fake Reservation is actually released). Every close* awaits its own
// lease's real close BEFORE narrating `release:<port>`, and records the observed state, so a caller
// can prove the lease was released -- the narration event alone is not lease proof.
//
// Returns the per-port registry ({ closed, lease }) the tests assert against.
function installVmPairAllocator(harness, pairs) {
  const queue = pairs.slice();
  const leases = new Map();
  harness.api._reserveFreePortPair = async () => {
    if (!queue.length) throw new Error('VM fixture allocator exhausted');
    const [port, memdaPort] = queue.shift();
    const ctm = await harness.api._reservePort(port);
    const memda = await harness.api._reservePort(memdaPort);
    leases.set(port, { lease: ctm, closed: false });
    leases.set(memdaPort, { lease: memda, closed: false });
    const release = async (p) => {
      await leases.get(p).lease.close(); // the real release: pushes `close:<p>` on the fake Reservation
      leases.get(p).closed = true;
      harness.events.push(`release:${p}`); // narration only, pushed after the real close resolved
    };
    return {
      port, memdaPort,
      closeCtm: () => release(port),
      closeMemda: () => release(memdaPort),
      closeAll: async () => { await release(port); await release(memdaPort); },
    };
  };
  return leases;
}

// Record every fs.rmSync/mkdirSync operation on the run data dir ITSELF (not its
// `<dataDir>/home/...` render-env subdirs, which every boot legitimately creates), without changing the
// fixture's behavior. This is exactly the _bootFreshPair `prepare` pair the fresh policy must never run:
// `rmSync(dataDir, {recursive:true})` followed by `mkdirSync(dataDir)`.
function recordDataDirOps(harness, dataDir) {
  const ops = [];
  for (const name of ['rmSync', 'mkdirSync']) {
    const real = harness.fs[name];
    harness.fs[name] = (target, ...rest) => {
      if (String(target) === dataDir) ops.push(`${name}:${target}`);
      return real(target, ...rest);
    };
  }
  return ops;
}

test('VM restartServer(portPolicy:"fresh") boots a new held pair while keeping dataDir, file identity and env; the old groups are cleaned first', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8103, 8104] });
  await harness.settle(harness.api.globalSetup());
  const leases = installVmPairAllocator(harness, [VM_PAIR_A]);
  const dataDir = harness.api.DATA_DIR;
  const ops = recordDataDirOps(harness, dataDir);
  const mark = harness.events.length;
  await harness.settle(harness.api.restartServer({ abrupt: true, portPolicy: 'fresh', env: { CTM_SESSION_HOST_PROCESS: '0' } }));
  const ev = harness.events.slice(mark);
  const idx = (needle) => ev.indexOf(needle);
  // Order: the old owned groups are signalled/cleaned, THEN the new pair is leased, THEN it spawns.
  assert.deepEqual(harness.signals.slice(0, 2), [{ pid: -8102, signal: 'SIGKILL' }, { pid: -8101, signal: 'SIGTERM' }], 'abrupt: the old CTM group is SIGKILLed, the fake SIGTERMed');
  assert.ok(idx('reserve:46100') >= 0 && idx('reserve:46101') >= 0, 'the fresh pair is leased');
  assert.ok(idx('spawn:fake') > idx('reserve:46101'), 'the fresh pair is leased before any new child spawns');
  // Real lease proof, not narration: each port's own VM lease actually closed, and its real `close:`
  // event precedes the `release:` narration line emitted right after the close resolved.
  for (const port of VM_PAIR_A) {
    assert.equal(leases.get(port).closed, true, `the held lease on ${port} was really closed`);
    assert.ok(ev.indexOf(`close:${port}`) >= 0, `the real close event for ${port} is on the record`);
    assert.ok(ev.indexOf(`close:${port}`) < ev.indexOf(`release:${port}`), `the ${port} narration follows its real close`);
  }
  assert.ok(idx('release:46101') > idx('reserve:46101') && idx('release:46101') < idx('spawn:fake'), 'Memda is released immediately before the fake spawns');
  assert.ok(idx('spawn:fake') < idx('release:46100') && idx('release:46100') < idx('spawn:ctm'), 'CTM is held until the fake is healthy, then released before the CTM spawn');
  assert.deepEqual(ops, [], 'a fresh restart never removes or recreates the data directory');
  const info = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  assert.equal(info.port, VM_PAIR_A[0], 'the port file records the fixture-selected fresh pair');
  assert.equal(info.memdaPort, VM_PAIR_A[1]);
  assert.equal(info.dataDir, dataDir, 'the data directory is preserved');
  assert.equal(info.fileKey, null, 'the file identity is preserved');
  assert.equal(info.fileSeq, 0);
  assert.equal(info.server.pid, 8104, 'the old owned CTM group is replaced');
  assert.equal(info.fakeMemda.pid, 8103);
  const ctmEnv = harness.spawned.at(-1).options.env;
  assert.equal(ctmEnv.CTM_SESSION_HOST_PROCESS, '0', 'the requested env override reached the fresh CTM child');
  assert.equal(ctmEnv.CTM_PORT, String(VM_PAIR_A[0]));
  assert.equal(ctmEnv.MEMDA_PORT, String(VM_PAIR_A[1]));
});

test('VM restartServer(portPolicy:"fresh") proves the old groups absent before leasing the new pair (non-abrupt)', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8103, 8104] });
  await harness.settle(harness.api.globalSetup());
  installVmPairAllocator(harness, [VM_PAIR_A]);
  const mark = harness.events.length;
  await harness.settle(harness.api.restartServer({ portPolicy: 'fresh' }));
  const ev = harness.events.slice(mark);
  const idx = (needle) => ev.indexOf(needle);
  // Group-verified stop first: both children's native close is observed, then the new pair is leased.
  assert.ok(idx('child-close:8101') >= 0 && idx('child-close:8102') >= 0, 'both old owned groups reached their real close');
  assert.ok(idx('reserve:46100') > idx('child-close:8102'), 'the new pair is leased only after the old groups are provably gone');
  assert.deepEqual(harness.signals.slice(0, 2), [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }], 'graceful stop, no SIGKILL');
  const info = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  assert.equal(info.port, VM_PAIR_A[0]);
  assert.equal(info.dataDir, harness.api.DATA_DIR);
});

test('VM restartServer(portPolicy:"fresh") refuses when an old owned group state is unknown, and never leases or spawns', async () => {
  const harness = makeLifecycleVm({ groupLookupAlwaysUnknown: true });
  await harness.settle(harness.api.globalSetup());
  installVmPairAllocator(harness, [VM_PAIR_A]);
  const mark = harness.events.length;
  await assert.rejects(() => harness.settle(harness.api.restartServer({ abrupt: true, portPolicy: 'fresh' })), /Unable to verify render-harness restart cleanup/);
  const ev = harness.events.slice(mark);
  assert.equal(ev.some((event) => event.startsWith('reserve:')), false, 'an unproven old group leases nothing');
  assert.equal(ev.includes('spawn:ctm'), false, 'and spawns nothing');
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'the ownership record is preserved');
});

test('VM restartServer invalid portPolicy is rejected before any event, signal, spawn, port-file read or reservation', async () => {
  for (const portPolicy of ['other', 42]) {
    const harness = makeLifecycleVm();
    await harness.settle(harness.api.globalSetup());
    installVmPairAllocator(harness, [VM_PAIR_A]);
    const before = {
      events: [...harness.events], signals: [...harness.signals],
      spawned: harness.spawned.length, files: [...harness.files.entries()],
    };
    await assert.rejects(() => harness.settle(harness.api.restartServer({ portPolicy })), /unknown portPolicy/);
    assert.deepEqual(harness.events, before.events, `portPolicy ${JSON.stringify(portPolicy)} must not touch the fixture`);
    assert.deepEqual(harness.signals, before.signals);
    assert.equal(harness.spawned.length, before.spawned);
    assert.deepEqual([...harness.files.entries()], before.files);
  }
});

test('VM restartServer same/omitted policy keeps the old pair and the existing hold/release order', async () => {
  for (const options of [{}, { portPolicy: 'same' }]) {
    const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8103, 8104] });
    await harness.settle(harness.api.globalSetup());
    const mark = harness.events.length;
    await harness.settle(harness.api.restartServer(options));
    const ev = harness.events.slice(mark);
    const idx = (needle) => ev.indexOf(needle);
    assert.ok(idx('reserve:46000') >= 0 && idx('reserve:46001') >= 0, 'the OLD pair is re-held, never a new one');
    assert.ok(idx('reserve:46000') < idx('spawn:fake') && idx('reserve:46001') < idx('spawn:fake'), 'both held before any child spawns');
    assert.ok(idx('close:46001') > idx('reserve:46001') && idx('close:46001') < idx('spawn:fake'), 'Memda released immediately before the fake spawns');
    assert.ok(idx('spawn:fake') < idx('close:46000') && idx('close:46000') < idx('spawn:ctm'), 'CTM held until the fake is healthy, released before the CTM spawn');
    const info = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
    assert.equal(info.port, 46000);
    assert.equal(info.memdaPort, 46001);
    assert.equal(info.server.pid, 8104);
  }
});

// The 'same' policy takes NO retry
// -- its contract is that the SAME port pair serves the restarted pair -- so both of its failure paths
// are pinned through restartServer itself here, not through the primitives underneath it.
test('VM restartServer("same") with a fake Memda that never answers fails after one attempt, naming the fake pid', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8103, 8104] });
  await harness.settle(harness.api.globalSetup());
  const mark = harness.spawned.length;
  harness.healthFailures.add(8103); // the fake the RESTART spawns never answers its /api/health
  const started = harness.api.restartServer({ portPolicy: 'same' });
  const outcome = started.then(() => null, (error) => error); // never an unhandled rejection
  // The fake's start deadline is the CTM child's budget (60 s by default = 600 virtual polls), and this
  // path has no retry pair to reach, so the default settle budget is not enough here.
  await harness.settle(outcome, VM_FAKE_START_DEADLINE_TURNS);
  const error = await outcome;
  // The error was constructed inside the VM realm, so `instanceof Error` is false here by design.
  assert.equal(error?.name, 'Error', 'a fake that never answered must reject the restart');
  assert.match(error.message, /Fake Memda did not start within \d+ms/);
  assert.equal(error.fakeMemdaPid, 8103, 'the deadline error names the fake child it lost');
  assert.deepEqual(harness.spawned.slice(mark).map((row) => row.kind), ['fake'], 'exactly one attempt, and no CTM child for a fake that never answered');
  assert.equal(harness.events.filter((event) => /retrying once on a new pair/.test(event)).length, 0, "a 'same' restart has no start-timeout retry to narrate");
  assert.ok(harness.signals.some(({ pid, signal }) => pid === -8103 && signal === 'SIGTERM'), 'the lost fake is cleaned up');
  assert.ok(harness.files.has('/vm-tmp/ports.json'), 'the ownership record is preserved for teardown');
  assert.deepEqual(vmHeldLeases(harness.events), [], 'neither this restart nor its failed attempt left a lease held');
});

test('VM restartServer("same") with a foreign listener on the held port fails with the occupied-ports error and holds nothing', async () => {
  // The port file already names port 46001 as LISTENED BY A FOREIGN PID (9901): the old pair is gone, so
  // the re-held port cannot be taken back and the 'same' contract cannot be honored on it.
  const harness = makeLifecycleVm({ foreignFake: true });
  const started = harness.api.restartServer({ portPolicy: 'same' });
  const outcome = started.then(() => null, (error) => error); // never an unhandled rejection
  await harness.settle(outcome);
  const error = await outcome;
  assert.equal(error?.name, 'Error', 'a foreign listener on the re-held port must reject the restart');
  assert.match(error.message, /Render-harness ports remain occupied after restart cleanup \(port 46001, listener pid 9901\)/);
  assert.deepEqual(harness.spawned, [], 'no replacement pair is spawned behind a foreign listener');
  assert.deepEqual(vmHeldLeases(harness.events), [], 'the already-re-held CTM port is released on the failure');
});

test('VM restartServer(portPolicy:"fresh") retries a tagged collision on another held pair without deleting data, and a non-collision rejects after one attempt', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8103, 8104] });
  await harness.settle(harness.api.globalSetup());
  const dataDir = harness.api.DATA_DIR;
  const ops = recordDataDirOps(harness, dataDir);
  const leases = installVmPairAllocator(harness, [VM_PAIR_A, VM_PAIR_B]);
  const payloads = [];
  const realSpawn = harness.api._spawnRenderPair;
  harness.api._spawnRenderPair = async (args) => {
    payloads.push(args);
    if (payloads.length === 1) {
      // Exactly the shape _tagPortCollision recognizes: an EADDRINUSE naming one of this pair's ports.
      const error = new Error(`Fresh server exited early with code 1. stderr:\n[FATAL] primary listener 127.0.0.1:${args.port}: EADDRINUSE after 5 attempts`);
      error.code = 'EADDRINUSE';
      error.renderPortCollision = true;
      throw error;
    }
    return realSpawn(args);
  };
  // A restart legitimately signals its OLD owned groups; capture the baseline (there is none yet after
  // setup) and assert that exactly those two verified identities are signalled -- never a
  // failed-attempt or foreign signal.
  const signalsBefore = harness.signals.length;
  await harness.settle(harness.api.restartServer({ portPolicy: 'fresh', env: { CTM_DISABLE_SCHEDULER: '1' } }));
  assert.equal(payloads.length, 2, 'the tagged collision was retried exactly once');
  assert.equal(payloads[0].port, VM_PAIR_A[0]);
  assert.equal(payloads[1].port, VM_PAIR_B[0], 'the retry uses the next held pair');
  assert.equal(payloads[0].dataDir, dataDir);
  assert.equal(payloads[1].dataDir, dataDir, 'the retry keeps the same data directory');
  assert.deepEqual(payloads[1].record, payloads[0].record, 'the file identity is unchanged across the retry');
  assert.equal(payloads[1].envOverrides.CTM_DISABLE_SCHEDULER, '1', 'the requested env override reaches the retry');
  assert.ok(harness.events.includes('release:46100') && harness.events.includes('release:46101'), 'the failed attempt releases its held pair');
  assert.deepEqual(ops, [], 'no attempt deletes or recreates the data directory');
  const info = JSON.parse(harness.files.get('/vm-tmp/ports.json'));
  assert.equal(info.port, VM_PAIR_B[0]);
  assert.equal(info.memdaPort, VM_PAIR_B[1]);
  // Exactly the two OLD owned groups, and nothing else: the failed attempt signals nothing (its
  // cleanup is `cleanupFailedAttempt` returning true) and no foreign/unowned process is ever targeted.
  const restartSignals = harness.signals.slice(signalsBefore);
  assert.deepEqual(restartSignals, [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }], 'only the verified old CTM/fake groups are signalled, no failed-attempt or foreign signal');
  assert.equal(restartSignals.every(({ pid }) => [-8101, -8102].includes(pid)), true, 'every restart signal targets a verified old owned identity');
  // The failed attempt released BOTH of its real fixtures leases, and the retry released its own.
  for (const port of [...VM_PAIR_A, ...VM_PAIR_B]) assert.equal(leases.get(port).closed, true, `the held lease on ${port} was really closed`);

  // A non-collision boundary error is not retried, and the single attempt still releases its pair.
  const second = makeLifecycleVm({ spawnPids: [8101, 8102] });
  await second.settle(second.api.globalSetup());
  const secondLeases = installVmPairAllocator(second, [VM_PAIR_C, VM_PAIR_B]);
  const secondSignalsBefore = second.signals.length;
  let attempts = 0;
  second.api._spawnRenderPair = async () => { attempts += 1; throw new Error('Fresh server exited early with code 1. stderr:\nSyntaxError: Unexpected token'); };
  await assert.rejects(() => second.settle(second.api.restartServer({ portPolicy: 'fresh' })), /SyntaxError/);
  assert.equal(attempts, 1, 'a non-collision is not retried');
  assert.deepEqual(second.signals.slice(secondSignalsBefore), [{ pid: -8102, signal: 'SIGTERM' }, { pid: -8101, signal: 'SIGTERM' }], 'the failing restart signals only its verified old owned groups');
  for (const port of VM_PAIR_C) {
    assert.equal(secondLeases.get(port).closed, true, `the single attempt really released its held lease on ${port}`);
    assert.ok(second.events.indexOf(`close:${port}`) < second.events.indexOf(`release:${port}`), `the ${port} narration follows its real close`);
  }
  assert.equal(secondLeases.has(VM_PAIR_B[0]), false, 'a non-collision never leases a second pair');
});

// Per-spec coverage RECORDING env. Present only when the lane gave the run an output dir.
async function spawnPairInVm(harness, fileSeq) {
  const dataDir = `${harness.api.DATA_DIR}/f-${fileSeq}`;
  await harness.settle(harness.api._spawnRenderPair({
    port: 46100, memdaPort: 46101, dataDir, label: 'coverage',
    selected: { root: '/vm-repo', entry: '/vm-repo/server.js' },
    record: { dataDir, fileKey: null, fileSeq },
  }));
}

test('CTM_RENDER_OUTPUT_DIR gives the CTM child NODE_V8_COVERAGE keyed by its fileSeq, never the fake Memda', async () => {
  const harness = makeLifecycleVm({ ambientEnv: { CTM_RENDER_OUTPUT_DIR: '/vm-out' } });
  await harness.settle(harness.api.globalSetup());
  try {
    harness.spawned.length = 0;
    await spawnPairInVm(harness, 7);
    const ctm = harness.spawned.find(row => row.kind === 'ctm').options.env;
    const fake = harness.spawned.find(row => row.kind === 'fake').options.env;
    assert.equal(ctm.NODE_V8_COVERAGE, path.join('/vm-out', 'coverage', 'server', 'f-7'));
    assert.equal(fake.NODE_V8_COVERAGE, undefined);
  } finally {
    await harness.settle(harness.api.globalTeardown());
  }
});

test('without CTM_RENDER_OUTPUT_DIR the spawned children carry no NODE_V8_COVERAGE and no coverage dir is written', async () => {
  const harness = makeLifecycleVm();
  await harness.settle(harness.api.globalSetup());
  try {
    harness.spawned.length = 0;
    await spawnPairInVm(harness, 7);
    assert.ok(harness.spawned.length >= 2);
    for (const row of harness.spawned) assert.equal(row.options.env.NODE_V8_COVERAGE, undefined);
    assert.equal([...harness.files.keys()].some(file => file.includes('coverage')), false);
  } finally {
    await harness.settle(harness.api.globalTeardown());
  }
});

// ---- Fixture-boundary color policy ---------------------------------------------------------
// Playwright forces FORCE_COLOR=1 into every render worker, while the shell that starts the gate
// commonly exports NO_COLOR=1; _renderEnv is the ONE place the render tree's env is composed, and
// the isolated CTM server hands its own env to every PTY fixture child. A child that inherits both
// gets Node's "The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set." diagnostic
// written onto the terminal the render scenarios assert against (a 165-166-byte foreign write
// after the fixture's own paint, codex visual-stability runner and alt-screen claude fixture
// alike). Node decides that warning in PRE-EXECUTION (internal/util/colors.refresh() runs while
// the built-in loads -- prepareMainThreadExecution -> setupHttpProxy -> node:assert -- before the
// fixture's first statement), so no fixture-side `delete process.env.NO_COLOR` can remove it; the
// contradiction has to be gone from the spawn env. These tests pin the normalization, the fact
// that ONLY that pair is touched, and that warnings are not suppressed.

test('_normalizeFixtureColorEnv drops a non-empty NO_COLOR only when a non-empty FORCE_COLOR contradicts it, and copies', () => {
  const base = { PATH: '/usr/bin', KEEP: 'yes' };
  assert.deepEqual(
    devServer._normalizeFixtureColorEnv({ ...base, NO_COLOR: '1', FORCE_COLOR: '1' }),
    { ...base, FORCE_COLOR: '1' },
  );
  // No contradiction -> the env is returned untouched (same object, nothing normalised).
  for (const env of [
    { ...base, NO_COLOR: '1' },
    { ...base, FORCE_COLOR: '1' },
    { ...base, NO_COLOR: '', FORCE_COLOR: '1' }, // '' is Node's own "unset" for both vars
    { ...base, NO_COLOR: '1', FORCE_COLOR: '' },
    { ...base, NO_COLOR: undefined, FORCE_COLOR: '1' },
  ]) {
    assert.equal(devServer._normalizeFixtureColorEnv(env), env, `must not touch ${JSON.stringify(env)}`);
  }
  const conflicted = { ...base, NO_COLOR: '1', FORCE_COLOR: '1' };
  const normalized = devServer._normalizeFixtureColorEnv(conflicted);
  assert.equal(conflicted.NO_COLOR, '1', 'the normalizer copies, it never mutates its input');
  assert.equal(normalized.NO_COLOR, undefined);
  assert.equal(devServer._normalizeFixtureColorEnv(null), null);
});

test('_renderEnv resolves the fixture color conflict on its copy and leaves the harness process env alone', () => {
  const priorNoColor = process.env.NO_COLOR;
  const priorForceColor = process.env.FORCE_COLOR;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-color-env-'));
  try {
    process.env.NO_COLOR = '1';
    process.env.FORCE_COLOR = '1';
    const env = devServer._renderEnv(47001, 47002, dataDir);
    assert.equal(env.NO_COLOR, undefined, 'the render tree and its fixture children must not inherit the contradictory NO_COLOR');
    assert.equal(env.FORCE_COLOR, '1', 'FORCE_COLOR is the surviving policy -- it already won the color decision');
    assert.equal(process.env.NO_COLOR, '1', 'the harness process env is never mutated');
    assert.equal(process.env.FORCE_COLOR, '1', 'the harness process env is never mutated');
    assert.equal(env.CTM_PORT, '47001');
    assert.equal(env.HOME, path.join(dataDir, 'home'));
    const fixtureEnv = path.join(dataDir, '.env');
    assert.equal(fs.readFileSync(fixtureEnv, 'utf8'), '# Isolated rendering fixture\n');
    const setup = require('../../../tools/setup');
    const previousDir = process.env.CTM_DATA_DIR;
    const previousSkip = process.env.CTM_SKIP_DOTENV;
    const configPath = path.join(dataDir, 'unexpected-first-run-config.json');
    try {
      process.env.CTM_DATA_DIR = dataDir;
      process.env.CTM_SKIP_DOTENV = '1';
      setup._setConfigPathForTests(configPath);
      assert.equal(setup.runIfNeeded(), false, 'the real setup guard skips a configured render fixture');
      assert.equal(fs.existsSync(configPath), false, 'first-run setup must not seed any config');
    } finally {
      setup._setConfigPathForTests(null);
      if (previousDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previousDir;
      if (previousSkip === undefined) delete process.env.CTM_SKIP_DOTENV; else process.env.CTM_SKIP_DOTENV = previousSkip;
    }
    fs.writeFileSync(fixtureEnv, '# Existing fixture settings\n');
    assert.equal(fs.existsSync(path.join(dataDir, 'home', 'bin', 'claude')), true, 'the published fake agent is untouched');
    // One variable alone keeps its inherited value (no over-normalisation).
    delete process.env.FORCE_COLOR;
    assert.equal(devServer._renderEnv(47001, 47002, dataDir).NO_COLOR, '1');
    assert.equal(fs.readFileSync(fixtureEnv, 'utf8'), '# Existing fixture settings\n', 'restarts retain fixture settings');
  } finally {
    if (priorNoColor === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = priorNoColor;
    if (priorForceColor === undefined) delete process.env.FORCE_COLOR; else process.env.FORCE_COLOR = priorForceColor;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a genuine fixture child that reads the public TTY color policy writes no NO_COLOR diagnostic under _renderEnv, still reports unrelated warnings, and keeps its ANSI/marker bytes', () => {
  // The child reads the policy through Node's PUBLIC reader -- tty.WriteStream.prototype
  // .getColorDepth(process.env) -- instead of relying on the diagnostic appearing by itself. That
  // is deliberate: Node also creates it during startup, but only inside `setupHttpProxy`
  // (node:internal/process/pre_execution), which returns early unless
  // `--use-env-proxy`/NODE_USE_ENV_PROXY is set AND one of HTTP_PROXY/HTTPS_PROXY/http_proxy/
  // https_proxy is present; loading undici there is what pulls in `internal/util/colors` and its
  // module-level `refresh()`. A runner that strips proxy vars for hermeticity therefore shows no
  // startup diagnostic at all, which says nothing about warnings being suppressed -- so the control
  // arm must ask for the color depth itself. No suppression flag is involved on either side.
  const ANSI = '\u001b[2J\u001b[H';
  const source = [
    "const depth = require('node:tty').WriteStream.prototype.getColorDepth(process.env);",
    "process.stdout.write('CODEX_VISUAL_STABILITY_READY\\r\\n');",
    `process.stdout.write(${JSON.stringify(`${ANSI}› SKILLS\r\n`)});`,
    "process.stdout.write('depth=' + depth + '\\r\\n');",
    "process.emitWarning('render-fixture-unrelated-warning', { type: 'RenderProbeWarning' });",
  ].join('');
  const runChild = (env) => spawnSync(process.execPath, ['-e', source], { env, encoding: 'utf8' });
  const priorNoColor = process.env.NO_COLOR;
  const priorForceColor = process.env.FORCE_COLOR;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-render-color-env-'));
  try {
    process.env.NO_COLOR = '1';
    process.env.FORCE_COLOR = '1';
    // Control arm: the pair exactly as inherited, read by the child's own getColorDepth() call.
    const inherited = runChild({ ...process.env });
    assert.match(inherited.stderr, /The 'NO_COLOR' env is ignored/, 'the inherited contradiction is what Node writes onto the terminal (node:internal/tty, warnOnDeactivatedColors)');
    assert.match(inherited.stderr, /render-fixture-unrelated-warning/, 'the control arm proves warnings reach stderr at all');

    const normalized = runChild(devServer._renderEnv(47011, 47012, dataDir));
    assert.equal(/NO_COLOR' env is ignored/.test(normalized.stderr), false, 'the fixture child must write no foreign diagnostic');
    assert.match(normalized.stderr, /render-fixture-unrelated-warning/, 'an unrelated Node warning must still be reported -- nothing is silenced');
    assert.equal(normalized.stdout, inherited.stdout, 'fixture bytes -- including the color depth the child read -- are preserved exactly');
    assert.equal(normalized.stdout, `CODEX_VISUAL_STABILITY_READY\r\n${ANSI}› SKILLS\r\ndepth=4\r\n`);
  } finally {
    if (priorNoColor === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = priorNoColor;
    if (priorForceColor === undefined) delete process.env.FORCE_COLOR; else process.env.FORCE_COLOR = priorForceColor;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Port-allocation regression. _twoFreePorts() historically PROBED: it bound one ephemeral port,
// closed it, and returned [first, first + 1] -- asserting by arithmetic that the neighbour was
// free. The caller then bound that neighbour itself, so a foreign listener holding it wins the
// number and the caller's own listen() dies with EADDRINUSE. The neighbour may equally have been
// occupied before the probe or been claimed after it, so the other actor and time are not
// determinable from a single run.
//
// This is a MECHANISM test over this file's OWN current helper text, not native-network
// proof: only _twoLeasedPorts is compiled -- verbatim, through the existing extractor -- into
// a fresh VM realm, together with
//   * an explicit allocator handing back two synthetic, deliberately NON-adjacent numbers,
//     and
//   * a native-free net stand-in that can only ever report 42011 (no real bind, no random
//     port, no timer, no host process).
// The leased-pair helper takes BOTH numbers from the allocator and therefore never reaches the
// stand-in; the old probing body can only ever produce [42011, 42012] and fails the pair
// assertion first. The native cases above remain the qualification -- this pins the mechanism
// that was misdesigned.
// ---------------------------------------------------------------------------
test('lease-first test pair preserves both nonadjacent leased numbers without probing', async () => {
  const source = fs.readFileSync(__filename, 'utf8');
  const helperSource = extractFunctionSource(source, '_twoLeasedPorts').text;

  // Non-adjacent on purpose: no probe can produce this pair, so the assertion below can only
  // pass for a helper that actually asks the allocator for both numbers.
  const leased = [42011, 42037];
  const allocatorCalls = [];
  const netCalls = { createServer: 0, listen: [], address: 0, close: 0 };

  class StandInNetServer extends EventEmitter {
    // Real Node signature is listen(port, host, callback); callback is what this helper awaits.
    listen(port, host, callback) {
      netCalls.listen.push([port, host]);
      if (typeof callback === 'function') callback();
      return this;
    }
    address() {
      netCalls.address += 1;
      return { port: leased[0] };
    }
    close(callback) {
      netCalls.close += 1;
      if (typeof callback === 'function') callback();
      return this;
    }
  }

  const actualHelper = vm.runInNewContext(`(${helperSource})`, {
    pickPortNumber: async () => {
      const value = leased[allocatorCalls.length];
      allocatorCalls.push(value);
      return value;
    },
    net: {
      createServer: () => {
        netCalls.createServer += 1;
        return new StandInNetServer();
      },
    },
  });

  const actualPair = await actualHelper();

  // FIRST the pair itself: the probing body answers [42011, 42012], which is exactly the
  // assertion it must fail -- not a realm-prototype or extraction-discovery error.
  assert.deepStrictEqual(Array.from(actualPair), [42011, 42037], 'both numbers come from the allocator, in order');
  assert.equal(allocatorCalls.length, 2, 'each half of the pair is leased exactly once');
  assert.deepStrictEqual(allocatorCalls, [42011, 42037]);
  assert.equal(netCalls.createServer, 0, 'a leased pair probes nothing');
  assert.deepStrictEqual(netCalls.listen, [], 'a leased pair binds nothing');
  assert.equal(netCalls.address, 0, 'the stand-in is never asked for a probed number');
  assert.equal(netCalls.close, 0, 'nothing is closed, because nothing was bound');
});

// =============================================================================================
// Terminal text read for assertions is LOGICAL
// lines -- a row xterm marks `isWrapped` belongs to the line above it, with no newline between.
// `getTerminalText` keeps returning the physical rows (per-row geometry specs depend on them);
// `getTerminalLogicalText` is its logical sibling, and `readTerminalRows` is the reader that
// `page.evaluate` serializes into the page, driven here with a fake window + fake buffer.
// =============================================================================================

test('a soft-wrapped row is joined into the logical line above it, so a long path stays one string', () => {
  const dir = `/private/var/folders/zz/example000000000000000000000gn/T/ctm-render-test-wrapped-${'x'.repeat(120)}/f-1/home/ws/project`;
  const cwdLine = `CTM_CWD=${dir}`;
  const pwdLine = `CTM_PWD=${dir}`;
  const buffer = fakeTerminalBuffer([
    { text: cwdLine.slice(0, 80) },
    { text: cwdLine.slice(80), wrapped: true },
    { text: pwdLine.slice(0, 80) },
    { text: pwdLine.slice(80), wrapped: true },
  ]);
  const rows = readRowsFromFakeWindow(buffer);
  assert.deepEqual(rows, [
    { text: cwdLine.slice(0, 80), isWrapped: false },
    { text: cwdLine.slice(80), isWrapped: true },
    { text: pwdLine.slice(0, 80), isWrapped: false },
    { text: pwdLine.slice(80), isWrapped: true },
  ]);
  const logical = terminalHelpers.joinLogicalLines(rows);
  assert.equal(logical, `${cwdLine}\n${pwdLine}`);
  assert.ok(logical.includes(cwdLine), 'the wrapped path reads as one contiguous string');
  assert.ok(logical.includes(pwdLine));
  // The physical join (getTerminalText's rule) splits the path mid-directory. That is the defect the
  // logical join removes FOR PATH ASSERTIONS, not a behavior change
  // to getTerminalText.
  assert.equal(rows.map((row) => row.text).join('\n').includes(cwdLine), false);
});

test('a wrapped first row, blank rows, and a missing buffer row all keep the join honest', () => {
  const buffer = fakeTerminalBuffer([
    null, // getLine can answer nothing at all: skipped, never a line
    { text: 'orphan-continuation', wrapped: true }, // nothing above it: starts its own logical line
    { text: '' }, // a blank physical row is still its own logical line
    { text: '', wrapped: true }, // ...and an empty wrap adds nothing to it
    { text: 'tail-a' },
    { text: 'tail-b', wrapped: true },
  ]);
  // A skipped row contributes nothing, an orphan continuation opens its own logical line (never glued
  // onto a line it does not continue), the blank row is its own line, and the last pair joins.
  assert.equal(terminalHelpers.joinLogicalLines(readRowsFromFakeWindow(buffer)), 'orphan-continuation\n\ntail-atail-b');
  // No session / no terminal is an empty read, not a throw.
  assert.equal(terminalHelpers.joinLogicalLines(readRowsFromFakeWindow(fakeTerminalBuffer([]), 'missing')), '');
  assert.equal(terminalHelpers.joinLogicalLines([]), '');
});

// =============================================================================================
// The fake Memda is a harness CHILD, so it gets the
// CTM child's startup budget (not a tighter one), and a start timeout -- which is not a collision --
// is retried exactly ONCE on a fresh port pair, naming both children when the second attempt loses.
// =============================================================================================

test('the fake Memda health budget is the CTM child start budget', () => {
  const modPath = require.resolve('../tests/rendering/helpers/dev-server.js');
  const prior = process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS;
  const freshFor = (value) => {
    process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS = value;
    delete require.cache[modPath];
    return require('../tests/rendering/helpers/dev-server.js');
  };
  try {
    for (const value of ['15000', '45000']) {
      const fresh = freshFor(value);
      assert.equal(fresh.FAKE_MEMDA_HEALTH_TIMEOUT_MS, Number(value), `CTM_RENDER_SERVER_START_TIMEOUT_MS=${value}`);
      assert.equal(fresh.FAKE_MEMDA_HEALTH_TIMEOUT_MS, fresh.SERVER_START_TIMEOUT_MS, 'one startup budget for both halves of the pair');
      // One call can spend THREE boots -- a start timeout, then a port
      // collision, then a successful boot -- so stop+reap (11 500 ms) is a single term and `boot`
      // (fake + CTM health, 2 x 60 000 ms by default) is summed three times: 11 500 + 3 x 120 000 =
      // 371 500 ms at the 60 s default. A restartServer (either port policy) runs the same stop+reap+
      // boot sequence, so restartServerBudgetMs() is the same quantity, never a second formula.
      assert.equal(fresh.freshServerBudgetMs(), 11_500 + 3 * 2 * Number(value));
      assert.equal(fresh.restartServerBudgetMs(), fresh.freshServerBudgetMs(), 'one budget for both start paths');
    }
  } finally {
    if (prior === undefined) delete process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS;
    else process.env.CTM_RENDER_SERVER_START_TIMEOUT_MS = prior;
    delete require.cache[modPath];
  }
});

test('a fake Memda that never answers is retried exactly once, then the error names both children', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102] });
  harness.healthFailures.add(8101);
  harness.healthFailures.add(8102);
  const started = harness.api.globalSetup();
  const outcome = started.then(() => null, (error) => error); // never an unhandled rejection
  await vmWaitFor(harness, () => harness.spawned.length >= 2, 'the second fake Memda attempt', VM_FAKE_START_DEADLINE_TURNS);
  harness.spawned[1].child.stderr.emit('data', 'fake-memda never reached listen()\n');
  // Both attempts ride the FULL fake start deadline (60 s by default = 600 virtual polls each).
  await harness.settle(outcome, 2 * VM_FAKE_START_DEADLINE_TURNS);
  const error = await outcome;
  // The error was constructed inside the VM realm, so `instanceof Error` is false here by design.
  assert.equal(error?.name, 'Error', 'two lost attempts must reject the boot');
  assert.match(error.message, /Fake Memda did not start within \d+ms/);
  assert.match(error.message, /fake-memda never reached listen\(\)/, "the timeout message carries the fake child's own stderr");
  assert.match(error.message, /fake Memda produced no health twice: attempt 1 pid 8101 \(\d+ms\), attempt 2 pid 8102 \(\d+ms\)/);
  assert.deepEqual(harness.spawned.map((row) => row.kind), ['fake', 'fake'], 'exactly two attempts, and no CTM child is spawned for a fake that never answered');
  const retries = harness.events.filter((event) => /retrying once on a new pair/.test(event));
  assert.equal(retries.length, 1, `exactly one retry line, got ${JSON.stringify(retries)}`);
  assert.match(retries[0], /fake Memda pid 8101 produced no health in \d+ms; retrying once on a new pair/);
  assert.ok(harness.signals.some(({ pid, signal }) => pid === -8101 && signal === 'SIGTERM'), 'the first lost child is cleaned up before the retry');
  assert.ok(harness.signals.some(({ pid, signal }) => pid === -8102 && signal === 'SIGTERM'), 'the second lost child is cleaned up too');
});

test('after one fake Memda start timeout the pair boots on a FRESH reservation', async () => {
  const harness = makeLifecycleVm({ spawnPids: [8101, 8102, 8103] });
  harness.healthFailures.add(8101); // only the FIRST fake never answers
  const started = harness.api.globalSetup();
  await vmWaitFor(harness, () => harness.spawned.filter((row) => row.kind === 'ctm').length === 1, 'the CTM child of the retry pair', 1200);
  await harness.settle(started);

  assert.deepEqual(harness.spawned.map((row) => row.kind), ['fake', 'fake', 'ctm'], 'the retry spawns fake then CTM');
  const retries = harness.events.filter((event) => /retrying once on a new pair/.test(event));
  assert.equal(retries.length, 1);
  assert.match(retries[0], /fake Memda pid 8101 produced no health in \d+ms; retrying once on a new pair/);
  const fakePorts = harness.spawned.filter((row) => row.kind === 'fake').map((row) => row.options.env.MEMDA_PORT);
  assert.equal(new Set(fakePorts).size, 2, `the retry must take a fresh port pair, got ${JSON.stringify(fakePorts)}`);
  const info = harness.api.getServerInfo();
  assert.equal(info.fakeMemda.pid, 8102, 'the port file records the ATTEMPT-2 fake');
  assert.equal(info.server.pid, 8103, 'and the CTM child booted against it');
  assert.equal(harness.signals.some(({ pid }) => pid === -8103), false, 'a successful boot signals nothing');
});

// =============================================================================================
// restartServer('same')'s worst case
// (11 500 ms of stop+reap plus a 120 000 ms boot) is larger than Playwright's per-test 60 s, so the
// terminal helper extends the RUNNING test's timeout by the harness budget before it stops anything --
// the callee's deadline lives inside its caller's, exactly as the beforeAll boot already does. The
// runner object reaches this module only through installRenderIsolation, so the wrapper is driven here
// with a fake test object and a stubbed dev-server restart (no server is started, nothing is spawned).
// =============================================================================================

test('restartServer extends the running test timeout by restartServerBudgetMs() before delegating', async () => {
  const info = {
    timeout: 60_000,
    set: [],
    setTimeout(ms) { this.set.push(ms); this.timeout = ms; },
  };
  // Only the three registrars are used; the callback itself is never run (that would boot a server).
  const fakeTest = { beforeAll() {}, beforeEach() {}, afterEach() {}, info: () => info };
  const realRestart = devServer.restartServer;
  const delegated = [];
  devServer.restartServer = async (options) => { delegated.push(options); return 'restarted'; };
  try {
    terminalHelpers.installRenderIsolation(fakeTest);
    assert.equal(await terminalHelpers.restartServer({ portPolicy: 'same' }), 'restarted');
    assert.deepEqual(delegated, [{ fileKey: null, portPolicy: 'same' }], 'the wrapper still delegates unchanged');
    assert.deepEqual(info.set, [60_000 + devServer.restartServerBudgetMs()], 'the caller deadline grows by the harness budget');

    // A test with no timeout (Playwright's 0 = no limit) keeps none: an extension is never a new limit.
    info.timeout = 0;
    await terminalHelpers.restartServer();
    assert.deepEqual(info.set, [60_000 + devServer.restartServerBudgetMs()], 'a 0 timeout stays 0');
  } finally {
    devServer.restartServer = realRestart;
    // installRenderIsolation is the only seam that captures the runner object; re-install a benign one so
    // no later case in this file can observe the fake above (nothing else here calls restartServer).
    terminalHelpers.installRenderIsolation({ beforeAll() {}, beforeEach() {}, afterEach() {}, info: () => ({ timeout: 0, setTimeout() {} }) });
  }
});

test('resolveServerRoot respects declared CTM workspaces and direct project roots', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'components', 'control');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['components/*'] }));
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: require('../package.json').name }));
  fs.writeFileSync(path.join(project, 'server.js'), "'use strict';\n");
  assert.equal(devServer.resolveServerRoot(root).entry, path.join(project, 'server.js'));
  assert.equal(devServer.resolveServerRoot(project).entry, path.join(project, 'server.js'));
});
