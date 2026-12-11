'use strict';

// A `--load` deflake campaign must not
// starve a landing post-merge verify, a commit gate, a nightly or a pre-commit check. This file
// pins the RULE -- tools/load-yield.js -- with fixtures and fakes only: it spawns no verify, gate,
// nightly, load campaign or `tools/cpu-burn.js` burner (the one process it does spawn is a
// short-lived `node -e` sleeper, whose pid is the "live foreign owner" of a fake verifier claim).
//
// * findBlockers reads the landing verifier claim through the REAL reader in a TEMP `git init`
// repo (so `state.landingDir(cwd)` resolves `<repo>/.git/landing`), and scans an INJECTED
// process table for the three script kinds, skipping self/ancestor pids. It is ASYNC (the
// production lister is the platform seam, packages/shared/platform/proc-info.js#listProcesses);
// * describeBlockers names each kind and pid;
// * waitUntilClear resolves only once a poll is clear, logging one line per distinct reason;
// * createYieldController pauses once, resumes once, and accumulates `yieldedMs`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const { findBlockers, describeBlockers, createYieldController, waitUntilClear, ancestorPids } = require('../tools/load-yield');
const { binDirName } = require('../packages/shared/repo-root');

// The tree's own entry-script directory: 'bin' in the tools checkout, 'tools' in the OSS export
// (the same probe tools/load-yield.js's SCRIPT_KINDS suffixes are spelled with). The absolute-path
// rows below build on it so a row exercises "an absolute path to the script matches" in EITHER
// layout, instead of pinning the tools checkout's `bin` segment.
const BIN_DIR = binDirName(__dirname);

// A throwaway `git init` repository: `git rev-parse --path-format=absolute --git-common-dir`
// resolves `<repo>/.git`, so `state.landingDir(<repo>)` is `<repo>/.git/landing` -- a TEMP-DIR
// fake git common dir. No real landing files are ever written; only the claim this test owns.
function tempGitRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'load-yield-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function claimPath(root) {
  return path.join(root, '.git', 'landing', 'verifier-claim.json');
}

function writeClaim(root, contents) {
  const file = claimPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
}

// A definite "dead pid": a process that has already exited (killed is ESRCH; a bogus high pid
// could read as alive through EINVAL, which is why the reader's contract is honoured literally).
function deadPid() {
  const done = spawnSync(process.execPath, ['-e', '0']);
  return done.pid;
}

// The real timer globals replaced by a recorder: no timer is created and nothing is waited for.
// `interval`/`timeout` hold the newest armed handle; the cases fire them by hand.
function fakeTimers() {
  const armed = { interval: [], timeout: [] };
  const cleared = [];
  return {
    armed,
    cleared,
    setInterval(fn, ms) { const handle = { fn, ms }; armed.interval.push(handle); return handle; },
    setTimeout(fn, ms) { const handle = { fn, ms }; armed.timeout.push(handle); return handle; },
    clearInterval(handle) { cleared.push(handle); },
    clearTimeout(handle) { cleared.push(handle); },
    runInterval() { armed.interval[armed.interval.length - 1].fn(); },
    runTimeout() { armed.timeout[armed.timeout.length - 1].fn(); },
  };
}

// Drain the microtask queue (and the next macrotask turn) so an async poll that was fired by hand
// has run to completion -- findBlockers is async, so its continuation is a microtask, not inline.
const flush = () => new Promise((resolve) => setImmediate(resolve));

// ── findBlockers: landing verify claim ──────────────────────────────────────────────────────────

test('findBlockers reports a LIVE foreign verifier claim as a landing-verify blocker', async (t) => {
  const repo = tempGitRepo(t);
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => { try { sleeper.kill('SIGKILL'); } catch { /* expected: already gone */ } });
  writeClaim(repo, { contract: 1, pid: sleeper.pid, token: 'abc', tip: 'abcd1234', since: '2026-11-29T23:00:00.000Z' });

  const blockers = await findBlockers({ cwd: repo, listProcesses: () => [] });
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].kind, 'landing-verify');
  assert.equal(blockers[0].pid, sleeper.pid);
  assert.match(blockers[0].detail, /tip=abcd1234/);
  assert.match(blockers[0].detail, /since=2026-11-29T23:00:00\.000Z/);
});

test('findBlockers ignores a claim naming a DEAD pid (a stale claim never wedges a campaign)', async (t) => {
  const repo = tempGitRepo(t);
  writeClaim(repo, { contract: 1, pid: deadPid(), token: 'abc', tip: 'abcd1234', since: '2026-11-29T23:00:00.000Z' });
  assert.deepEqual(await findBlockers({ cwd: repo, listProcesses: () => [] }), []);
});

test('findBlockers ignores a claim naming this very process', async (t) => {
  const repo = tempGitRepo(t);
  writeClaim(repo, { contract: 1, pid: process.pid, token: 'abc', tip: 'abcd1234', since: '2026-11-29T23:00:00.000Z' });
  assert.deepEqual(await findBlockers({ cwd: repo, listProcesses: () => [] }), []);
});

test('findBlockers refuses on an UNREADABLE claim (conservative, never "free")', async (t) => {
  const repo = tempGitRepo(t);
  writeClaim(repo, 'not json{');
  const blockers = await findBlockers({ cwd: repo, listProcesses: () => [] });
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].kind, 'landing-verify');
  assert.equal(blockers[0].detail, 'verifier claim unreadable');
});

test('findBlockers reports nothing when the claim is absent', async (t) => {
  const repo = tempGitRepo(t);
  assert.equal(fs.existsSync(claimPath(repo)), false);
  assert.deepEqual(await findBlockers({ cwd: repo, listProcesses: () => [] }), []);
});

test('findBlockers refuses on a claim the reader throws over (conservative, never "free")', async () => {
  const warnings = [];
  const blockers = await findBlockers({
    cwd: process.cwd(),
    readVerifierClaim: () => { throw new Error('boom'); },
    listProcesses: () => [],
    log: (line) => warnings.push(line),
  });
  assert.deepEqual(blockers, [{ kind: 'landing-verify', pid: null, detail: 'verifier claim unreadable' }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /verifier claim unreadable/);
});

// ── findBlockers: process table ─────────────────────────────────────────────────────────────────

const NO_CLAIM = () => null;

test('findBlockers names a gate, nightly and pre-commit from the process table, and nothing else', async () => {
  const rows = [
    { pid: 456, command: 'bash tools/test-gate.sh --commit' },
    { pid: 457, command: `node /srv/${BIN_DIR}/nightly-gate.sh` },
    { pid: 458, command: 'node tools/fast-precommit.js --staged' },
    { pid: 459, command: 'node tools/cpu-burn.js' },
    { pid: 460, command: 'bash tools/deflake.sh tests/x.test.js --load' },
  ];
  const blockers = await findBlockers({ cwd: process.cwd(), readVerifierClaim: NO_CLAIM, listProcesses: () => rows, selfPid: 1 });
  assert.deepEqual(blockers, [
    { kind: 'gate', pid: 456, detail: 'tools/test-gate.sh' },
    { kind: 'nightly', pid: 457, detail: `/srv/${BIN_DIR}/nightly-gate.sh` },
    { kind: 'precommit', pid: 458, detail: 'tools/fast-precommit.js' },
  ]);
});

test('findBlockers skips this process and every ancestor pid', async () => {
  const rows = [
    { pid: 999, command: 'bash tools/test-gate.sh' },
    { pid: 1000, command: 'bash tools/test-gate.sh --fast' },
    { pid: 1001, command: 'node tools/fast-precommit.js' },
  ];
  const blockers = await findBlockers({
    cwd: process.cwd(),
    readVerifierClaim: NO_CLAIM,
    listProcesses: () => rows,
    selfPid: 999,
    ancestorPids: [1000],
  });
  assert.deepEqual(blockers, [{ kind: 'precommit', pid: 1001, detail: 'tools/fast-precommit.js' }]);
});

test('findBlockers never matches a lookalike path (suffix, not substring)', async () => {
  const rows = [
    { pid: 1, command: 'node tools/test-gate.sh.bak' },
    { pid: 2, command: 'node docs/bin/test-gate.sh.md' },
    { pid: 3, command: 'node tools/host-load.js 20' },
 // A path that is only an ARGUMENT is not a running gate (an agent reading the script).
    { pid: 4, command: 'grep -n lock tools/test-gate.sh' },
    { pid: 5, command: `less /srv/${BIN_DIR}/nightly-gate.sh` },
    { pid: 6, command: 'node tools/bounded.js --deadline-ms 60 -- bash tools/test-gate.sh' },
  ];
  assert.deepEqual(await findBlockers({ cwd: process.cwd(), readVerifierClaim: NO_CLAIM, listProcesses: () => rows, selfPid: 0 }), []);
});

test('findBlockers reports NO process blockers and warns once when the lister fails', async () => {
  const warnings = [];
  const blockers = await findBlockers({
    cwd: process.cwd(),
    readVerifierClaim: NO_CLAIM,
    listProcesses: () => { throw new Error('ps: not found'); },
    log: (line) => warnings.push(line),
  });
  assert.deepEqual(blockers, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /process table scan failed/);
});

// ── describeBlockers ────────────────────────────────────────────────────────────────────────────

test('describeBlockers names each kind and its pid', () => {
  const text = describeBlockers([
    { kind: 'landing-verify', pid: 123, detail: 'tip=abcd1234 since=2026-11-29T23:00:00.000Z' },
    { kind: 'gate', pid: 456, detail: 'tools/test-gate.sh' },
    { kind: 'nightly', pid: 457, detail: 'tools/nightly-gate.sh' },
    { kind: 'precommit', pid: 458, detail: 'tools/fast-precommit.js' },
  ]);
  assert.match(text, /landing post-merge verify pid=123 tip=abcd1234 since=2026-11-29T23:00:00\.000Z/);
  assert.match(text, /gate pid=456 \(tools\/test-gate\.sh\)/);
  assert.match(text, /nightly pid=457 \(tools\/nightly-gate\.sh\)/);
  assert.match(text, /pre-commit check pid=458 \(tools\/fast-precommit\.js\)/);
  assert.match(text, /; /, 'blockers are joined into one sentence');
});

test('describeBlockers renders an unreadable claim without a pid', () => {
  assert.equal(
    describeBlockers([{ kind: 'landing-verify', pid: null, detail: 'verifier claim unreadable' }]),
    'landing post-merge verify (verifier claim unreadable)',
  );
});

// ── waitUntilClear ──────────────────────────────────────────────────────────────────────────────

test('waitUntilClear resolves only after a clear poll, logging one line per distinct reason', async () => {
  const timers = fakeTimers();
  const logs = [];
  const scripted = [
    [{ kind: 'gate', pid: 1, detail: 'tools/test-gate.sh' }],
    [{ kind: 'gate', pid: 1, detail: 'tools/test-gate.sh' }],
    [],
  ];
  let index = 0;
  let settled = null;
  const promise = waitUntilClear({
    findBlockers: () => scripted[Math.min(index++, scripted.length - 1)],
    log: (line) => logs.push(line),
    timers,
    pollMs: 1000,
  }).then(() => { settled = 'resolved'; });

  await flush();
  assert.equal(index, 1, 'the first poll runs immediately');
  assert.equal(settled, null, 'still blocked');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^\[host-load\] not starting: gate pid=1 \(tools\/test-gate\.sh\)$/);

  timers.runTimeout();
  await flush();
  assert.equal(index, 2);
  assert.equal(settled, null, 'a repeat of the same reason does not settle the wait');
  assert.equal(logs.length, 1, 'the same description is logged once');

  timers.runTimeout();
  await promise;
  assert.equal(settled, 'resolved');
  assert.equal(index, 3);
  assert.equal(logs.length, 1);
});

test('waitUntilClear logs again when the blocking description changes', async () => {
  const timers = fakeTimers();
  const logs = [];
  const scripted = [
    [{ kind: 'gate', pid: 1, detail: 'tools/test-gate.sh' }],
    [{ kind: 'nightly', pid: 2, detail: 'tools/nightly-gate.sh' }],
    [],
  ];
  let index = 0;
  const promise = waitUntilClear({
    findBlockers: () => scripted[Math.min(index++, scripted.length - 1)],
    log: (line) => logs.push(line),
    timers,
    pollMs: 1000,
  });
  await flush();
  timers.runTimeout();
  await flush();
  assert.equal(logs.length, 2, 'a changed reason is logged again');
  assert.match(logs[0], /gate pid=1/);
  assert.match(logs[1], /nightly pid=2/);
  timers.runTimeout();
  await promise;
});

test('waitUntilClear settles at once on an already-aborted signal and resolves when clear', async () => {
  const aborted = new AbortController();
  aborted.abort();
  let polls = 0;
  await waitUntilClear({ findBlockers: () => { polls += 1; return []; }, log: () => {}, timers: fakeTimers(), signal: aborted.signal });
  assert.equal(polls, 0, 'an aborted signal never polls');

  const timers = fakeTimers();
  await waitUntilClear({ findBlockers: () => [], log: () => {}, timers });
  assert.equal(timers.armed.timeout.length, 0, 'a clear first poll arms no timer');
});

// ── createYieldController ───────────────────────────────────────────────────────────────────────

test('createYieldController pauses once, resumes once, and accumulates yieldedMs', async () => {
  const timers = fakeTimers();
  const calls = [];
  let clock = 0;
  const scripted = [
    [{ kind: 'gate', pid: 1, detail: 'tools/test-gate.sh' }],
    [{ kind: 'gate', pid: 1, detail: 'tools/test-gate.sh' }],
    [],
  ];
  let index = 0;
  const controller = createYieldController({
    findBlockers: () => scripted[Math.min(index++, scripted.length - 1)],
    pauseBurners: () => calls.push('pause'),
    resumeBurners: () => calls.push('resume'),
    log: () => {},
    timers,
    pollMs: 1000,
    now: () => clock,
  });

  controller.start();
  assert.equal(timers.armed.interval.length, 1, 'one poll interval');
  assert.equal(timers.armed.interval[0].ms, 1000);

  timers.runInterval();
  await flush();
  assert.deepEqual(calls, ['pause'], 'the first blocked poll pauses the burners');
  assert.equal(controller.yielded, true);

  clock = 20000;
  timers.runInterval();
  await flush();
  assert.deepEqual(calls, ['pause'], 'a still-blocked poll does not pause again');
  assert.ok(controller.yieldedMs >= 20000, 'an in-progress yield is counted at read time');

  clock = 30000;
  timers.runInterval();
  await flush();
  assert.deepEqual(calls, ['pause', 'resume'], 'the first clear poll resumes');
  assert.equal(controller.yieldedMs, 30000, 'the span is added to the running total');
  assert.equal(controller.yielded, false);

  timers.runInterval();
  await flush();
  assert.deepEqual(calls, ['pause', 'resume'], 'a clear poll after resuming does nothing');

  controller.stop();
  assert.deepEqual(timers.cleared, [timers.armed.interval[0]], 'stop() clears the poll');
});

test('createYieldController keeps a running total across two yields', async () => {
  const timers = fakeTimers();
  let clock = 0;
  const scripted = [[{ kind: 'gate', pid: 1, detail: 'x' }], [], [{ kind: 'gate', pid: 1, detail: 'x' }], []];
  let index = 0;
  const controller = createYieldController({
    findBlockers: () => scripted[Math.min(index++, scripted.length - 1)],
    pauseBurners: () => {},
    resumeBurners: () => {},
    log: () => {},
    timers,
    pollMs: 1000,
    now: () => clock,
  });
  controller.start();
  timers.runInterval();            // yield 1 begins at 0
  await flush();
  clock = 5000;
  timers.runInterval();            // resume -> +5000
  await flush();
  clock = 8000;
  timers.runInterval();            // yield 2 begins at 8000
  await flush();
  clock = 11000;
  timers.runInterval();            // resume -> +3000
  await flush();
  assert.equal(controller.yieldedMs, 8000);
});

// ── ancestorPids ────────────────────────────────────────────────────────────────────────────────

test('ancestorPids walks the parent chain, stopping at init and at a repeat', () => {
  const tree = { 50: 40, 40: 30, 30: 1 };
  assert.deepEqual(ancestorPids(50, { getParentPid: (pid) => (pid in tree ? tree[pid] : null) }), [40, 30]);
  const loop = { 7: 8, 8: 7 };
  assert.deepEqual(ancestorPids(7, { getParentPid: (pid) => loop[pid] }), [8, 7], 'a cycle stops the walk once a pid repeats');
  assert.deepEqual(ancestorPids(7, { getParentPid: () => { throw new Error('no ps'); } }), [], 'a probe failure yields no ancestors');
});
