'use strict';

// liveness / status CALL COUNTS. The stall is call count, not per-call cost, so every test
// here asserts how many probes a path performs, never how long it took.
//
//   computeRestartPreflight calls the alive() seam at most once per distinct pid per invocation
//           (`alive(record.pid)` ran once per session).
//   An adopted daemon pays ONE listPidRow + ONE getProcessUptime for 10 consecutive getStatus()
//           cache misses; once its pid dies, the next adopt proves itself again.
//   The status body a client receives is unchanged (same keys, uptime/startedAt format).
//
// Not pinned here: the update-gate route carries a per-request `open_turn_hold=0`
// waiver a 30 s cache cannot hold, so the two callers are untouched and nothing here tests them.
//
// Every process op below is an injected FAKE: this file never reads the real ps table, never spawns a
// process and never signals a real process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { computeRestartPreflight } = require('../lib/restart-preflight');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');
const { createPidFacts } = require('../lib/memda-supervisor-pid-facts');

// A port nothing listens on, so waitForPortFree()'s connect() fails fast. Never 3456/3457.
const IDLE_PORT = 49880;
const PID_FILE_PID = 4242;
const UPTIME_SECONDS = 1234;

function makeConfigDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ctm-memda-per-pid-memo-${label}-`));
}

function writePidFile(configDir, pid = PID_FILE_PID) {
  fs.writeFileSync(path.join(configDir, 'memda.pid'), `${pid}\n`);
}

function nativeDeps() {
  return {
    async check() { return { ok: true, code: 'ok', message: 'ok' }; },
    async rebuild() { return { ok: true }; },
    shouldRebuild() { return false; },
  };
}

// Counting harness: every injected process op records its calls, so a test can assert how many `ps`
// reads (per-pid vs whole-table) one code path actually performed. `mcpMonitorIntervalMs: 0` keeps the
// readiness monitor disarmed -- these tests are about the reads, not about a live daemon.
function buildHarness({ configDir, alive = new Set([PID_FILE_PID]), table = [] }) {
  const calls = { listPidsWithPpid: 0, listPidRow: [], getProcessUptime: [], kill: [] };
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: 0,
    mcpReadyTimeoutMs: 0,
    lifecycleJournalPath: path.join(configDir, 'lifecycle.jsonl'),
    nativeDeps: nativeDeps(),
    processOps: {
      pid: 1000,
      kill(pid, signal) {
        calls.kill.push([pid, signal]);
        if (signal === 0 && alive.has(pid)) return;
        throw Object.assign(new Error(`ESRCH ${pid}`), { code: 'ESRCH' });
      },
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() {
        calls.listPidsWithPpid += 1;
        return table;
      },
      async listPidRow(pid) {
        calls.listPidRow.push(pid);
        return alive.has(pid) ? [{ pid, ppid: 1, command: 'Memda' }] : [];
      },
      async getProcessUptime(pid) {
        calls.getProcessUptime.push(pid);
        return UPTIME_SECONDS;
      },
    },
  });
  return { supervisor, calls, alive };
}

test('40 hosted sessions on 2 host pids cost 2 alive() reads per preflight', () => {
  const hostRecords = [{ hostId: 'h1', pid: 1111 }, { hostId: 'h2', pid: 2222 }];
  const sessions = Array.from({ length: 40 }, (_, i) => ({ id: `s${i}` }));
  const reads = [];
  const preflight = computeRestartPreflight({
    sessions,
    sessionHostManager: {
      hostCompatibility: new Map([['h1', { reason: 'compatible' }], ['h2', { reason: 'compatible' }]]),
      hostIdForSession: (id) => (Number(id.slice(1)) % 2 === 0 ? 'h1' : 'h2'),
      hostRecordForId: () => null,
    },
    hostRecords,
    isProcessAlive: (pid) => { reads.push(pid); return true; },
    hostCodeDiffers: () => false,
  });

  assert.equal(preflight.willAdopt.length, 40, 'every hosted session is predicted as adopted');
  assert.deepEqual([...reads].sort((a, b) => a - b), [1111, 2222], 'one liveness read per distinct host pid, not per session');
  assert.equal(reads.filter((pid) => pid === 1111).length, 1);
  assert.equal(reads.filter((pid) => pid === 2222).length, 1);
});

test('10 getStatus() cache misses cost 1 listPidRow + 1 getProcessUptime; a dead pid re-proves', async () => {
  const configDir = makeConfigDir('adopted');
  writePidFile(configDir);
  const { supervisor, calls, alive } = buildHarness({ configDir });

  const bodies = [];
  for (let i = 0; i < 10; i += 1) {
    // getStatus() is the UNCACHED path, so every call here is a genuine cache miss.
    const status = await supervisor.getStatus();
    assert.equal(status.running, true, `read ${i}: the adopted daemon is alive`);
    assert.equal(status.pid, PID_FILE_PID);
    assert.equal(status.pidSource, 'pid_file');
    bodies.push(JSON.stringify(status));
  }

  assert.deepEqual(calls.listPidRow, [PID_FILE_PID], 'the ownership proof is read ONCE for a live pid');
  assert.equal(calls.listPidsWithPpid, 0, 'the pid-file path never needs the whole process table');
  assert.deepEqual(calls.getProcessUptime, [PID_FILE_PID], 'the start time is read ONCE for a live pid');

  // The body keeps the pre-change shapes -- integer uptime seconds and an ISO startedAt,
  // reproduced from the SAME instant the one ps answer named.
  const first = JSON.parse(bodies[0]);
  assert.equal(first.uptime, UPTIME_SECONDS);
  assert.equal(typeof first.startedAt, 'string');
  const startedAtMs = Date.parse(first.startedAt);
  assert.ok(Number.isFinite(startedAtMs), 'startedAt parses as a date');
  assert.equal(first.startedAt, new Date(startedAtMs).toISOString());
  for (const body of bodies) {
    const status = JSON.parse(body);
    assert.deepEqual(Object.keys(status).sort(), Object.keys(first).sort(), 'the status body keeps the exact same keys');
    assert.equal(status.startedAt, first.startedAt, 'startedAt is stable while the pid lives');
    assert.ok(
      status.uptime === first.uptime || status.uptime === first.uptime + 1,
      'uptime advances by whole seconds from the same start instant',
    );
  }

  // The daemon dies and a successor reuses the same pid: the next adopt must prove itself again.
  alive.delete(PID_FILE_PID);
  const dead = await supervisor.getStatus();
  assert.equal(dead.running, false, 'a dead daemon is never reported as running');
  assert.equal(dead.pidSource, 'stale_pid_file');

  writePidFile(configDir); // the successor writes the same pid number
  alive.add(PID_FILE_PID);
  const readopted = await supervisor.getStatus();
  assert.equal(readopted.running, true);
  assert.deepEqual(calls.listPidRow, [PID_FILE_PID, PID_FILE_PID], 'a reused pid is proven again, never remembered');
  assert.deepEqual(calls.getProcessUptime, [PID_FILE_PID, PID_FILE_PID], 'and timed again');
});

test('a FAILED (non-array) per-pid probe is not remembered as unowned', async () => {
  const configDir = makeConfigDir('probe-failed');
  writePidFile(configDir);
  const calls = { listPidRow: 0, listPidsWithPpid: 0 };
  let failProbe = true;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: 0,
    mcpReadyTimeoutMs: 0,
    nativeDeps: nativeDeps(),
    processOps: {
      pid: 1000,
      kill() {}, // every pid is "alive": the probe, not liveness, is what this test varies
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { calls.listPidsWithPpid += 1; return []; },
      async listPidRow(pid) {
        calls.listPidRow += 1;
        return failProbe ? null : [{ pid, ppid: 1, command: 'Memda' }];
      },
    },
  });

  // A "not owned" verdict rewrites/removes the stale pid file, so re-assert it before each read: the
  // pid-file branch is what this test exercises.
  const read = async () => { writePidFile(configDir); return supervisor.getStatus(); };

  assert.equal((await read()).running, false, 'a FAILED probe must never read as owned');
  assert.equal((await read()).running, false);
  assert.equal(calls.listPidRow, 2, 'a failed probe is retried, never cached as "not ours"');

  failProbe = false;
  const adopted = await read();
  assert.equal(adopted.running, true, 'the first successful probe still adopts');
  assert.equal(adopted.pidSource, 'pid_file');
  await read();
  assert.equal(calls.listPidRow, 3, 'and then it is remembered');
});

test('a THROWING per-pid probe is caught, never adopts, and is retried', async () => {
  // The failure path of the `try/catch` this change added around the ownership probe: a probe that rejects
  // must degrade to "not proven owned" (never an exception out of getStatus()), and must not be
  // remembered as a verdict.
  const configDir = makeConfigDir('probe-throws');
  writePidFile(configDir);
  let probes = 0;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: 0,
    mcpReadyTimeoutMs: 0,
    nativeDeps: nativeDeps(),
    processOps: {
      pid: 1000,
      kill() {},
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return []; },
      async listPidRow() { probes += 1; throw new Error('ps -p exploded'); },
    },
  });

  const read = async () => { writePidFile(configDir); return supervisor.getStatus(); };
  const first = await read();
  assert.equal(first.running, false, 'a throwing probe proves nothing and must not adopt');
  await read();
  assert.equal(probes, 2, 'a throwing probe is retried, never cached');
});

test('an unreadable start time yields NO uptime/startedAt and is never cached', async () => {
  // The failure path of `pidFacts.resolveTiming`: getProcessUptime throws -> processTiming's catch
  // answers `{}`, so the body gains no timing keys, and the next read asks again.
  const configDir = makeConfigDir('timing-throws');
  writePidFile(configDir);
  let timingReads = 0;
  const supervisor = createMemdaSupervisor({
    ctmDir: __dirname,
    configDir,
    memdaPort: IDLE_PORT,
    mcpMonitorIntervalMs: 0,
    mcpReadyTimeoutMs: 0,
    nativeDeps: nativeDeps(),
    processOps: {
      pid: 1000,
      kill() {},
      async findPidsByExactCommand() { return []; },
      async findListeningPidsByExactCommand() { return []; },
      async listPidsWithPpid() { return []; },
      async listPidRow(pid) { return [{ pid, ppid: 1, command: 'Memda' }]; },
      async getProcessUptime() { timingReads += 1; throw new Error('ps -o etime exploded'); },
    },
  });

  const first = await supervisor.getStatus();
  assert.equal(first.running, true, 'the ownership probe still adopts');
  assert.equal(first.uptime, undefined, 'an unreadable start time adds no uptime');
  assert.equal(first.startedAt, undefined, 'and no startedAt');
  await supervisor.getStatus();
  assert.equal(timingReads, 2, 'an unreadable start time is never cached as a fact');
});

// ---------------------------------------------------------------------------------------------
// Unit tests for lib/memda-supervisor-pid-facts.js -- the extracted per-pid memo.
// ---------------------------------------------------------------------------------------------

test('module: sweep(isAlive) drops dead pids and keeps live ones', () => {
  const facts = createPidFacts();
  facts.setOwned(101, { pid: 101 });
  facts.setStartedAt(101, 5_000);
  facts.setOwned(202, { pid: 202 });
  facts.setStartedAt(303, 7_000);

  const alivePids = new Set([101, 303]);
  facts.sweep((pid) => alivePids.has(pid));

  assert.deepEqual(facts.get(101), { ownedRow: { pid: 101 }, startedAtMs: 5_000 }, 'a live pid keeps both facts');
  assert.equal(facts.get(202), undefined, 'a dead pid is dropped');
  assert.deepEqual(facts.get(303), { startedAtMs: 7_000 }, 'a live pid with only a start time keeps it');
});

test('module: clear() empties every entry', () => {
  const facts = createPidFacts();
  facts.setOwned(1, null);
  facts.setStartedAt(2, 1234);
  assert.notEqual(facts.get(1), undefined);

  facts.clear();

  assert.equal(facts.get(1), undefined);
  assert.equal(facts.get(2), undefined);
});

test('module: a FAILED probe is never recorded; a real "no row" answer is', async () => {
  const facts = createPidFacts();

  // (a) a non-array answer (the caller's wrapper turns a throw into null): proves nothing, not recorded.
  let nonArrayProbes = 0;
  const nonArray = await facts.ownershipRow(9, async () => { nonArrayProbes += 1; return null; });
  assert.equal(nonArray, undefined, 'a non-array probe owns nothing');
  assert.equal(facts.get(9), undefined, 'and records nothing');
  await facts.ownershipRow(9, async () => { nonArrayProbes += 1; return null; });
  assert.equal(nonArrayProbes, 2, 'so the next call probes again');

  // (b) a rejected probe propagates (the supervisor wraps it); nothing is recorded either.
  await assert.rejects(facts.ownershipRow(10, async () => { throw new Error('ps failed'); }));
  assert.equal(facts.get(10), undefined, 'a rejected probe records nothing');

  // (c) a SUCCESSFUL probe whose table has no row for this pid is a real verdict: record it as
  //     "ownedRow: undefined" so it is not probed again.
  let emptyProbes = 0;
  const probeEmpty = async () => { emptyProbes += 1; return [{ pid: 999, ppid: 1, command: 'Memda' }]; };
  assert.equal(await facts.ownershipRow(11, probeEmpty), undefined, 'no row means not owned');
  assert.deepEqual(facts.get(11), { ownedRow: undefined }, 'a real "not ours" answer IS remembered');
  assert.equal(await facts.ownershipRow(11, probeEmpty), undefined);
  assert.equal(emptyProbes, 1, 'and is not probed a second time');

  // (d) a matching row is returned and remembered.
  let matchProbes = 0;
  const probeMatch = async () => { matchProbes += 1; return [{ pid: 12, ppid: 1, command: 'Memda' }]; };
  assert.deepEqual(await facts.ownershipRow(12, probeMatch), { pid: 12, ppid: 1, command: 'Memda' });
  assert.deepEqual(facts.get(12), { ownedRow: { pid: 12, ppid: 1, command: 'Memda' } });
  await facts.ownershipRow(12, probeMatch);
  assert.equal(matchProbes, 1, 'a live pid is proven once');
});

test('module: resolveTiming memoizes the start instant and formats {uptime, startedAt}', async () => {
  const facts = createPidFacts();
  const t0 = Date.parse('2026-12-01T00:00:00.000Z');
  let probes = 0;
  const probe = async () => { probes += 1; return 600; };

  const first = await facts.resolveTiming(21, t0, probe);
  assert.deepEqual(first, { uptime: 600, startedAt: '2026-11-30T23:50:00.000Z' });
  assert.equal(facts.get(21).startedAtMs, t0 - 600_000);

  // A later read reuses the SAME start instant and advances uptime by whole seconds -- no second ps.
  const later = await facts.resolveTiming(21, t0 + 90_000, probe);
  assert.deepEqual(later, { uptime: 690, startedAt: '2026-11-30T23:50:00.000Z' });
  assert.equal(probes, 1, 'the start time is read once per live pid');

  // An unreadable answer (non-finite or negative) yields {} and is not recorded.
  assert.deepEqual(await facts.resolveTiming(22, t0, async () => 'not-a-number'), {});
  assert.deepEqual(await facts.resolveTiming(23, t0, async () => Number.NaN), {});
  assert.deepEqual(await facts.resolveTiming(25, t0, async () => -5), {});
  assert.equal(facts.get(22), undefined, 'an unparseable start time records nothing');
  assert.equal(facts.get(23), undefined);
  assert.equal(facts.get(25), undefined, 'a negative start time records nothing');

  // A null/empty answer is a failed read (HEAD coerced it to uptime 0 via `Number(null) === 0`); now that
  // the start time is memoized per pid, recording it would pin "started now" forever, so it records nothing.
  assert.deepEqual(await facts.resolveTiming(26, t0, async () => null), {});
  assert.deepEqual(await facts.resolveTiming(27, t0, async () => ''), {});
  assert.equal(facts.get(26), undefined, 'a null start time records nothing');
  assert.equal(facts.get(27), undefined, 'an empty start time records nothing');

  // A rejected probe propagates to processTiming's catch.
  await assert.rejects(facts.resolveTiming(24, t0, async () => { throw new Error('ps failed'); }));
  assert.equal(facts.get(24), undefined);
});
