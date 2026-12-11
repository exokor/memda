'use strict';

// The nightly yields to the landing queue, and is BOUNDED.
//
// These four cases are the final section of tests-integration/nightly-schedule.test.js, moved here
// whole because that file crossed the file-size warning limit (tools/file-size-lint.js warns at 70% of
// 1500 lines). They are registered from their ORIGINAL position by that file's own
// `registerLandingScheduleTests({ ... })` call, so their titles, their order and their fixture tree
// are unchanged: nothing here is re-ordered, re-titled or narrowed, and the section comment the
// cases carried in place is kept verbatim below.
//
// Dependencies: the module under test (`schedule`) and the parent's own fixtures/seams (`fixture`,
// `at`, `readJson`, `IDLE_HOST`, `BOUNDED` -- all os.tmpdir() scratch worlds) are injected at
// registration; the node builtins are required here directly.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

function registerLandingScheduleTests({ schedule, fixture, at, readJson, IDLE_HOST, BOUNDED }) {
  // --- the nightly yields to the landing queue, and is BOUNDED --------------------------
  //
  // The landing queue's depth is a SEAM (like loadavg/cpus), so these cases never read a real landing
  // root; the bound is asserted on the command the tick hands its own spawn seam, so no gate runs.

  test('decide() defers the night while the landing queue has work, only before the admission deadline', () => {
    const queued = { queued: 2, inProgress: 0 };
    const running = { queued: 0, inProgress: 1 };
    const deadline = at(3, 30) + schedule.ADMISSION_DEADLINE_MS;
    // Before the deadline: a queued or in-progress landing job defers the night. A deferral is not an
    // attempt (the retry budget is untouched) and the depth it saw rides on the decision.
    assert.deepEqual(schedule.decide({ nowMs: at(4, 0), last: null, attempts: [], landing: queued }), { action: 'skip', reason: 'landing-queue', landing: queued });
    assert.deepEqual(schedule.decide({ nowMs: at(4, 0), last: null, attempts: [], landing: running }), { action: 'skip', reason: 'landing-queue', landing: running });
    assert.deepEqual(schedule.decide({ nowMs: deadline - 1, last: null, attempts: [], landing: queued }), { action: 'skip', reason: 'landing-queue', landing: queued });
    // At and after the deadline the night STARTS: landing rows already come ahead of the
    // nightly's own broker rows, so waiting longer would only lose the night.
    assert.deepEqual(schedule.decide({ nowMs: deadline, last: null, attempts: [], landing: queued }), { action: 'run', reason: 'due', load1: 0, ncpu: 1, landing: queued });
    assert.deepEqual(schedule.decide({ nowMs: at(9, 0), last: null, attempts: [], landing: running }), { action: 'run', reason: 'due', load1: 0, ncpu: 1, landing: running });
    // An empty queue is not a deferral, and an UNREADABLE depth is UNKNOWN -- never zero: do not skip.
    assert.deepEqual(schedule.decide({ nowMs: at(4, 0), last: null, attempts: [], landing: { queued: 0, inProgress: 0 } }), { action: 'run', reason: 'due', load1: 0, ncpu: 1, landing: { queued: 0, inProgress: 0 } });
    assert.deepEqual(schedule.decide({ nowMs: at(4, 0), last: null, attempts: [], landing: 'unknown' }), { action: 'run', reason: 'due', load1: 0, ncpu: 1, landing: 'unknown' });
    // A caller that never asks about the landing queue keeps the earlier answer byte for byte.
    assert.deepEqual(schedule.decide({ nowMs: at(4, 0), last: null, attempts: [] }), { action: 'run', reason: 'due', load1: 0, ncpu: 1 });
    // The terminal/attempts skips are unchanged and still come first.
    assert.equal(schedule.decide({ nowMs: at(5, 0), last: { finishedAtMs: at(4, 45), verdict: 'PASS' }, attempts: [], landing: queued }).reason, 'satisfied');
    assert.equal(schedule.decide({ nowMs: at(4, 30), last: null, attempts: [at(3, 31), at(4, 1), at(4, 2)].map(startedAtMs => ({ startedAtMs })), landing: queued }).reason, 'attempts-exhausted');
    assert.equal(schedule.landingDepthWaiting(queued), 2);
    assert.equal(schedule.landingDepthWaiting(running), 1);
    assert.equal(schedule.landingDepthWaiting('unknown'), 0);
    assert.equal(schedule.landingDepthWaiting(null), 0);
  });

  test('tick() reads the depth through its seam and never spends an attempt on a landing-queue deferral', (t) => {
    const world = fixture(t);
    const spawns = [];
    const atMs = at(4, 0);
    const run = (landingDepth) => schedule.tick({
      paths: world.paths, gatePath: world.gatePath, now: () => atMs,
      spawn: (command) => { spawns.push(command); return { exitCode: 0 }; },
      notify: () => {}, ...IDLE_HOST, landingDepth,
    });

    const deferred = run(() => ({ queued: 3, inProgress: 0 }));
    assert.equal(deferred.action, 'skip');
    assert.equal(deferred.reason, 'landing-queue');
    assert.deepEqual(deferred.landing, { queued: 3, inProgress: 0 });
    assert.equal(spawns.length, 0, 'a deferred night runs no gate');
    assert.equal(schedule.readAttempts(path.join(world.paths.root, schedule.ATTEMPTS_FILE)).length, 0, 'a deferral is not an attempt');
    // The deferral is retried inside the same window (the next 30 min firing), never parked to the
    // next window.
    assert.equal(readJson(path.join(world.paths.root, schedule.HEALTH_FILE)).nextEligible, atMs + 30 * 60 * 1000);

    // A depth read that THROWS is unknown: the night runs and says so.
    const unknown = run(() => { throw new Error('landing root unreadable'); });
    assert.equal(unknown.action, 'run');
    assert.equal(unknown.reason, 'due');
    assert.equal(unknown.landing, 'unknown');
    assert.equal(spawns.length, 1);

    // And an empty landing queue is simply no reason to wait.
    const empty = run(() => ({ queued: 0, inProgress: 0 }));
    assert.equal(empty.action, 'run');
    assert.deepEqual(empty.landing, { queued: 0, inProgress: 0 });
  });

  test('tick() launches the gate through bounded.js at RUNNING_SILENT_MS, and a 124/137 exit is a deadline', (t) => {
    const world = fixture(t);
    const atMs = at(4, 0);
    const run = (spawn) => schedule.tick({
      paths: world.paths, gatePath: world.gatePath, now: () => atMs, spawn, notify: () => {}, ...IDLE_HOST, platform: 'linux',
    });

    assert.equal(schedule.RUNNING_SILENT_MS, 8 * 60 * 60 * 1000);
    let command = null;
    const ok = run((value) => { command = value; return { exitCode: 0 }; });
    assert.equal(ok.run.reason, null, 'an ordinary exit carries no deadline reason');
    assert.equal(command.command, process.execPath);
    assert.deepEqual(command.args, [BOUNDED, '--deadline-ms', String(schedule.RUNNING_SILENT_MS), '--', 'bash', world.gatePath]);
    assert.equal(schedule.deadlineReason(0), null);

    // bounded.js exits 124 on its own deadline and 137 when the SIGKILL escalation was needed; both
    // are recorded as a FAILED ATTEMPT with `reason: 'deadline'`, in the file and in the read-back.
    const attemptsPath = path.join(world.paths.root, schedule.ATTEMPTS_FILE);
    fs.rmSync(attemptsPath, { force: true });
    const killed = run(() => ({ exitCode: 124 }));
    assert.equal(killed.run.exitCode, 124);
    assert.equal(killed.run.reason, 'deadline');
    assert.deepEqual(fs.readFileSync(attemptsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
      { startedAtMs: atMs, finishedAtMs: null, exitCode: null, load1: 0, ncpu: 1 },
      { startedAtMs: atMs, finishedAtMs: atMs, exitCode: 124, load1: 0, ncpu: 1, reason: 'deadline' },
    ]);
    assert.deepEqual(schedule.readAttempts(attemptsPath), [{ startedAtMs: atMs, finishedAtMs: atMs, exitCode: 124, reason: 'deadline' }]);
    assert.equal(schedule.deadlineReason(124), 'deadline');
    assert.equal(schedule.deadlineReason(137), 'deadline');
    // The health line names the deadline instead of leaving an anonymous non-terminal night.
    assert.match(readJson(path.join(world.paths.root, schedule.HEALTH_FILE)).detail, /1 attempt\(s\) ended at the 8h deadline/);

    fs.rmSync(attemptsPath, { force: true });
    const sigkilled = run(() => ({ exitCode: 137 }));
    assert.equal(sigkilled.run.reason, 'deadline');
    assert.deepEqual(fs.readFileSync(attemptsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)).slice(-1), [
      { startedAtMs: atMs, finishedAtMs: atMs, exitCode: 137, load1: 0, ncpu: 1, reason: 'deadline' },
    ]);
  });

  // --- The landing depth is read through the LAYOUT TABLE --------------
  //
  // `readLandingDepth` must not hard-code the source layout: the OSS export moves
  // packages/ctm/ -> packages/ctm/ and renames tools/ -> tools/. The CTM project directory is
  // therefore the layout table's (tools/lib-repo-layout.js#projectDirs), and a tree whose table cannot
  // place the CTM project is UNKNOWN -- the fail-open contract -- never a read of some other queue.

  test('the landing depth resolves through the layout table, and an unplaceable tree is UNKNOWN', (t) => {
    const modules = schedule.ctmLandingModules();
    assert.ok(modules, 'this tree carries the CTM project at the directory the layout table names');
    assert.equal(typeof modules.queueLib.listJobs, 'function');
    assert.equal(typeof modules.landingDir, 'function');
    const depth = schedule.readLandingDepth();
    assert.ok(depth === 'unknown'
      || (Number.isInteger(depth.queued) && Number.isInteger(depth.inProgress)), `expected a depth or 'unknown', got ${JSON.stringify(depth)}`);

    // A tree the table cannot place as the CTM project: UNKNOWN, and no queue is read at all.
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-layout-'));
    t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
    assert.equal(schedule.ctmLandingModules({ repoRoot: elsewhere }), null);
    assert.equal(schedule.readLandingDepth({ cwd: elsewhere }), 'unknown');
  });
}

module.exports = { registerLandingScheduleTests };
