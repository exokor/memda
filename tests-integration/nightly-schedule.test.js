'use strict';

// The nightly gate's durable schedule: the scheduler core's
// decide()/health() tables, the tick lock, the
// notification dedupe, the tick's private storage writes, the CLI, and the abuse
// meta-test. Every seam under test is a function parameter: no env flag, no plist
// toggle, and no real `nightly-gate.sh` is ever executed -- the CLI case runs a
// stub gate placed in a throwaway repo.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { copyFixtureClosure } = require('../tests/helpers/fixture-tree');
// The repository's entry-script directory NAME, from the tree's own resolver ('bin' here,
// 'tools' in the memda-oss export): every fixture below lays out `<fixture>/<BIN_DIR_NAME>/...`.
// The bounded wrapper's path comes from the same helper (binScript), never from a
// literal repo-root 'bin' join (tools/layout-literal-lint.js's join-segment rule).
const { binDirName, binScript } = require('../packages/shared/repo-root.js');
const BIN_DIR_NAME = binDirName(__dirname);
// The landing-queue/deadline cases share this test's OSS destination and use its existing fixtures.
const { registerLandingScheduleTests } = require('../tests/helpers/nightly-schedule-landing');
const api = require('../tools/nightly-receipt');
const schedule = require('../tools/nightly-schedule');

const REPO = path.join(__dirname, '..');
const BOUNDED = binScript('bounded.js', __dirname);
const YEAR = 2026;
const MONTH = 9;   // October (0-based)
const DAY = 16;
const HOUR = 3600000;

function at(hour, minute, day = DAY) { return new Date(YEAR, MONTH, day, hour, minute, 0, 0).getTime(); }
function dayMs(day) { return new Date(YEAR, MONTH, day, 12, 0, 0, 0).getTime(); }

function git(root, args) { return execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', root, ...args], { encoding: 'utf8', env: sanitizedGitEnv() }).trim(); }

// The fseventsd-runaway recurrence contract:
// a `copyBin` fixture copies only the relative-require closure of the
// two CLIs the copied tools/ is spawned for -- never all 1,031 files of tools. And every fixture `git`
// command disarms auto gc and auto maintenance on its own command line, with the fixture repo's local
// config as the same disarm for child processes: `git commit` otherwise spawns a DETACHED `git
// maintenance run --auto --quiet --detach` child (ppid 1, `git repack -d -l --cruft ... --write-midx`)
// that keeps writing `.git/objects/info/packs` and `.git/info/refs` after the test returns -- exactly
// the writer that made the world teardown `fs.rmSync` fail with ENOTEMPTY (same disarm as
// tests-integration/release-repair-policy.test.js and test-gate-red-attribution.test.js:77-81).
// The copied tools/ must carry `bounded.js` too -- the scheduler now launches the gate
// THROUGH it (and copyFixtureClosure follows its own relative requires). The names are built from
// BIN_DIR_NAME, never a literal 'bin', so the fixture lays out the bin dir THIS tree really uses
// ('bin' in the source checkout, 'tools' in the memda-oss export).
const FIXTURE_TREE_ENTRIES = [`${BIN_DIR_NAME}/nightly-schedule.js`, `${BIN_DIR_NAME}/nightly-receipt-status.js`, `${BIN_DIR_NAME}/bounded.js`];

function fixture(t, { copyBin = false } = {}) {
  const worldRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-schedule-')));
  t.after(() => fs.rmSync(worldRoot, { recursive: true, force: true }));
  const root = path.join(worldRoot, 'repo');
  const home = path.join(worldRoot, 'home');
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(home, '.cache'), { recursive: true, mode: 0o700 });
  if (copyBin) copyFixtureClosure({ sourceRoot: REPO, destRoot: root, entries: FIXTURE_TREE_ENTRIES });
  // The copied closure follows RELATIVE requires only, but a copied program reaches a BARE
  // workspace specifier: tools/bounded.js -> packages/ctm/lib/restart-inhibitors.js ->
  // `@memda/shared/platform/proc-info`. That resolves through node_modules, which the fixture must
  // therefore carry -- so link this checkout's hoisted install (the `@memda/*` workspace links live
  // there) and keep it out of the fixture commit, exactly as the other closure fixtures do. Without
  // it the gate's deadline wrapper dies with MODULE_NOT_FOUND and writes nothing.
  if (copyBin) {
    fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\n');
  }
  fs.writeFileSync(path.join(root, 'tracked'), 'x\n');
  git(root, ['init', '--quiet', '-b', 'main']);
  // A fixture commit otherwise spawns a detached `git maintenance run --auto` writer that
  // keeps repacking .git/objects after teardown (ENOTEMPTY on .git/objects/info/packs);
  // disarm it repo-locally before the fixture makes any commit.
  git(root, ['config', 'gc.auto', '0']);
  git(root, ['config', 'maintenance.auto', 'false']);
  git(root, ['config', 'user.email', 'x@example.test']);
  git(root, ['config', 'user.name', 'x']);
  git(root, ['add', '.']);
  git(root, ['commit', '--quiet', '-m', 'fixture']);
  const paths = api.resolveNightlyPaths({ repoRoot: root, env: { HOME: home } });
  const gatePath = path.join(worldRoot, 'stub-gate.sh');
  fs.writeFileSync(gatePath, '#!/bin/bash\nexit 0\n', { mode: 0o700 });
  return { worldRoot, root, home, paths, gatePath };
}

function writeReceipt(paths, runId, verdict, finishedAtMs, startedAtMs = finishedAtMs - 60000) {
  return api.writeNightlyReceipt({ paths, runId, receipt: { schema: 2, runId, verdict, startedAtMs, finishedAtMs } });
}

function mode(file) { return fs.statSync(file).mode & 0o777; }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

// Every in-process tick pins the host load. These suites run on hosts whose
// load1 is far above the 1.5 x ncpu admission ceiling, so a tick reading the real load would
// defer the night instead of running it and every earlier run assertion would flip. The
// pinned host is idle by one CPU.
const IDLE_HOST = { loadavg: () => 0, cpus: () => 1 };

// --- The pure run/skip table -------------------------------------------------

test('decide() is the run/skip table, and the 03:30 boundary is local and inclusive', () => {
  assert.equal(schedule.DUE_HOUR, 3);
  assert.equal(schedule.DUE_MINUTE, 30);
  assert.equal(schedule.MAX_ATTEMPTS_PER_WINDOW, 3);

  // Window start is the most recent local 03:30; the day rolls back before 03:30.
  assert.equal(schedule.windowStart(at(3, 30)), at(3, 30));
  assert.equal(schedule.windowStart(at(3, 31)), at(3, 30));
  assert.equal(schedule.windowStart(at(3, 29)), at(3, 30, DAY - 1));
  assert.equal(schedule.windowStart(at(23, 59)), at(3, 30));
  assert.equal(schedule.windowStart(at(0, 1)), at(3, 30, DAY - 1));
  assert.equal(schedule.nextWindowStart(at(3, 31)), at(3, 30, DAY + 1));
  assert.equal(schedule.nextWindowStart(at(3, 29)), at(3, 30));

  const inWindow = [at(3, 31), at(4, 1), at(4, 31)].map(startedAtMs => ({ startedAtMs }));
  const yesterday = [at(3, 31, DAY - 1), at(4, 1, DAY - 1), at(4, 31, DAY - 1)].map(startedAtMs => ({ startedAtMs }));
  const cases = [
    { name: 'no receipt -> run(due)', nowMs: at(4, 0), last: null, attempts: [], expect: { action: 'run', reason: 'due' } },
    { name: 'PASS finished inside the window -> skip(satisfied)', nowMs: at(5, 0), last: { finishedAtMs: at(3, 45), verdict: 'PASS' }, attempts: [], expect: { action: 'skip', reason: 'satisfied' } },
    { name: 'PASS finished before the window -> run(due)', nowMs: at(5, 0), last: { finishedAtMs: at(3, 0), verdict: 'PASS' }, attempts: [], expect: { action: 'run', reason: 'due' } },
    { name: 'FAIL finished inside the window -> skip(satisfied)', nowMs: at(5, 0), last: { finishedAtMs: at(3, 31), verdict: 'FAIL' }, attempts: [], expect: { action: 'skip', reason: 'satisfied' } },
    { name: 'INCONCLUSIVE inside the window, attempts left -> run(due)', nowMs: at(4, 30), last: { finishedAtMs: at(3, 31), verdict: 'INCONCLUSIVE' }, attempts: inWindow.slice(0, 1), expect: { action: 'run', reason: 'due' } },
    { name: 'INCONCLUSIVE inside the window, 3 attempts -> skip(attempts-exhausted)', nowMs: at(5, 0), last: { finishedAtMs: at(4, 40), verdict: 'INCONCLUSIVE' }, attempts: inWindow, expect: { action: 'skip', reason: 'attempts-exhausted' } },
    { name: '3 attempts in the window with no receipt at all -> skip(attempts-exhausted)', nowMs: at(5, 0), last: null, attempts: inWindow, expect: { action: 'skip', reason: 'attempts-exhausted' } },
    { name: "yesterday's exhausted window does not leak into today", nowMs: at(3, 31), last: { finishedAtMs: at(4, 40, DAY - 1), verdict: 'INCONCLUSIVE' }, attempts: yesterday, expect: { action: 'run', reason: 'due' } },
    { name: 'a terminal receipt inside a window with 3 attempts still wins -> satisfied', nowMs: at(5, 0), last: { finishedAtMs: at(4, 40), verdict: 'PASS' }, attempts: inWindow, expect: { action: 'skip', reason: 'satisfied' } },
  ];
  for (const item of cases) {
    // A caller that passes no load is read as an idle 1-CPU host, so the
    // run/skip answers above are unchanged; the load rides along on the decision.
    assert.deepEqual(schedule.decide({ nowMs: item.nowMs, last: item.last, attempts: item.attempts }), { ...item.expect, ...(item.expect.action === 'run' ? { load1: 0, ncpu: 1 } : {}) }, item.name);
  }

  // 03:29 vs 03:30 against one receipt finished at 03:29 today.
  const boundary = { finishedAtMs: at(3, 29), verdict: 'PASS' };
  assert.deepEqual(schedule.decide({ nowMs: at(3, 29), last: boundary, attempts: [] }), { action: 'skip', reason: 'satisfied' });
  assert.deepEqual(schedule.decide({ nowMs: at(3, 30), last: boundary, attempts: [] }), { action: 'run', reason: 'due', load1: 0, ncpu: 1 });
});

// --- The admission rule and its 07:30 deadline ---------------------------

test('decide() defers a due night while the host is busy and admits it at or after the admission deadline', () => {
  assert.equal(schedule.LOAD_ADMIT_FACTOR, 1.5);
  assert.equal(schedule.ADMISSION_DEADLINE_MS, 4 * HOUR);
  const start = at(3, 30);
  const deadline = start + schedule.ADMISSION_DEADLINE_MS;
  const busy = { load1: 24, ncpu: 16 };   // exactly 1.5 x 16: macOS batch(1) holds here

  // Busy before the deadline -> host-busy, and the decision carries the load it saw.
  assert.deepEqual(schedule.decide({ nowMs: at(4, 0), last: null, attempts: [], ...busy }),
    { action: 'skip', reason: 'host-busy', load1: 24, ncpu: 16 });
  // At and after the deadline the night runs regardless of load: a night is never skipped.
  assert.deepEqual(schedule.decide({ nowMs: deadline, last: null, attempts: [], ...busy }),
    { action: 'run', reason: 'due', load1: 24, ncpu: 16 });
  assert.deepEqual(schedule.decide({ nowMs: deadline + 1, last: null, attempts: [], ...busy }),
    { action: 'run', reason: 'due', load1: 24, ncpu: 16 });
  // Just below the threshold is idle enough.
  assert.deepEqual(schedule.decide({ nowMs: at(4, 0), last: null, attempts: [], load1: 23.9, ncpu: 16 }),
    { action: 'run', reason: 'due', load1: 23.9, ncpu: 16 });
  assert.deepEqual(schedule.decide({ nowMs: at(4, 0), last: null, attempts: [], load1: 10, ncpu: 16 }),
    { action: 'run', reason: 'due', load1: 10, ncpu: 16 });
  // A busier host does not defer further; the deadline is the only bound.
  assert.equal(schedule.decide({ nowMs: at(6, 0), last: null, attempts: [], load1: 398, ncpu: 16 }).reason, 'host-busy');

  // Satisfied and attempts-exhausted are decided before load, exactly as before.
  assert.deepEqual(schedule.decide({ nowMs: at(5, 0), last: { finishedAtMs: at(3, 45), verdict: 'PASS' }, attempts: [], ...busy }),
    { action: 'skip', reason: 'satisfied' });
  assert.deepEqual(schedule.decide({ nowMs: at(5, 0), last: null, attempts: [at(3, 31), at(4, 1), at(4, 31)].map(startedAtMs => ({ startedAtMs })), ...busy }),
    { action: 'skip', reason: 'attempts-exhausted' });
});

// --- Health ------------------------------------------------------------------

test('health() reports ok/red/stale/stuck with the imported 36h freshness ceiling', () => {
  const nowMs = at(5, 0);
  const attempts = [at(3, 31), at(4, 1), at(4, 31)].map(startedAtMs => ({ startedAtMs }));
  assert.equal(api.MAX_AGE_MS, 36 * HOUR);

  const cases = [
    { name: 'fresh PASS -> ok', last: { finishedAtMs: nowMs - HOUR, verdict: 'PASS', runId: 'run-pass' }, attempts: [], expect: 'ok' },
    { name: 'FAIL -> red', last: { finishedAtMs: nowMs - HOUR, verdict: 'FAIL', runId: 'run-fail' }, attempts: [], expect: 'red' },
    { name: 'no receipt -> stale', last: null, attempts: [], expect: 'stale' },
    { name: 'PASS older than MAX_AGE_MS -> stale', last: { finishedAtMs: nowMs - 37 * HOUR, verdict: 'PASS', runId: 'run-old' }, attempts: [], expect: 'stale' },
    { name: '3 attempts in the window, no terminal verdict -> stuck', last: { finishedAtMs: nowMs - HOUR, verdict: 'INCONCLUSIVE', runId: 'run-inconclusive' }, attempts, expect: 'stuck' },
    { name: 'INCONCLUSIVE with attempts left -> ok (the schedule will retry)', last: { finishedAtMs: nowMs - HOUR, verdict: 'INCONCLUSIVE', runId: 'run-inconclusive' }, attempts: attempts.slice(0, 1), expect: 'ok' },
    { name: 'terminal verdict inside a 3-attempt window -> not stuck', last: { finishedAtMs: at(4, 45), verdict: 'PASS', runId: 'run-late-pass' }, attempts, expect: 'ok' },
    { name: 'FAIL dominates staleness (FAIL is listed first)', last: { finishedAtMs: nowMs - 48 * HOUR, verdict: 'FAIL', runId: 'run-old-fail' }, attempts: [], expect: 'red' },
    { name: 'no receipt at all with 3 attempts in the window -> stale (clause order)', last: null, attempts, expect: 'stale' },
  ];
  for (const item of cases) {
    const result = schedule.health({ nowMs, last: item.last, attempts: item.attempts });
    assert.equal(result.state, item.expect, `${item.name}: ${JSON.stringify(result)}`);
    assert.equal(result.runId, item.last ? item.last.runId : null, item.name);
    assert.equal(typeof result.detail, 'string');
    assert.ok(result.detail.length > 0, item.name);
  }

  // The ceiling is a parameter, not a constant read inside.
  const stale = schedule.health({ nowMs, last: { finishedAtMs: nowMs - 2 * HOUR, verdict: 'PASS', runId: 'run-ceiling' }, attempts: [], maxAgeMs: HOUR });
  assert.equal(stale.state, 'stale');
  assert.throws(() => schedule.health({ nowMs, last: null, attempts: [], maxAgeMs: 0 }));
  assert.throws(() => schedule.decide({ nowMs: 'yesterday', attempts: [] }));
});

// --- The tick lock -----------------------------------------------------------

test('a live holder yields skip:running and a lock whose pid is dead is reclaimed', async (t) => {
  const world = fixture(t);
  const lockDir = path.join(world.paths.root, schedule.LOCK_DIRECTORY);
  const before = spawn('node', ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => before.kill('SIGKILL'));
  await new Promise((resolve, reject) => { before.once('spawn', resolve); before.once('error', reject); });

  // A live holder owns the lock: the second tick does not run, and decide() is never reached.
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(lockDir, 'pid'), `${before.pid}\n`, { mode: 0o600 });
  let spawns = 0;
  const blocked = schedule.tick({ paths: world.paths, gatePath: world.gatePath, spawn: () => { spawns += 1; return { exitCode: 0 }; } });
  assert.equal(blocked.status, schedule.SKIP_RUNNING);
  assert.equal(blocked.holderPid, before.pid);
  assert.equal(spawns, 0);
  assert.equal(fs.existsSync(path.join(world.paths.root, schedule.ATTEMPTS_FILE)), false);

  // A dead pid is reclaimed, not honoured.
  fs.writeFileSync(path.join(lockDir, 'pid'), '999999\n', { mode: 0o600 });
  assert.equal(schedule.acquireLock(world.paths.root).acquired, true);
  assert.equal(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8').trim(), String(process.pid));

  // A missing pid file is a stale lock too.
  schedule.releaseLock({ acquired: true, directory: lockDir });
  assert.equal(fs.existsSync(lockDir), false);
  fs.mkdirSync(lockDir, { mode: 0o700 });
  assert.equal(schedule.acquireLock(world.paths.root).acquired, true);

  // The lock is released by the tick that took it.
  schedule.releaseLock({ acquired: true, directory: lockDir });
  const result = schedule.tick({ paths: world.paths, gatePath: world.gatePath, spawn: () => ({ exitCode: 0 }), notify: () => {}, ...IDLE_HOST });
  assert.equal(result.status, 'ok');
  assert.equal(result.action, 'run');
  assert.equal(fs.existsSync(lockDir), false);
});

// --- attempts.jsonl + health.json under a temp HOME, gate never really run ---

test('tick writes private attempts.jsonl/health.json through `caffeinate -i bash <gate>` and never touches receipts', (t) => {
  const world = fixture(t);
  const nowMs = at(4, 0);
  const commands = [];
  const run = (atMs = nowMs) => schedule.tick({
    paths: world.paths, gatePath: world.gatePath, now: () => atMs,
    spawn: (command) => { commands.push(command); return { exitCode: 0 }; },
    notify: () => {}, ...IDLE_HOST,
  });

  const first = run();
  assert.equal(first.status, 'ok');
  assert.equal(first.action, 'run');
  // The gate is launched through tools/bounded.js under RUNNING_SILENT_MS, so a hung night
  // ends at the same ceiling the scheduler already used to call a run "silent".
  assert.deepEqual(commands, [schedule.gateCommand(world.gatePath, process.platform, { deadlineMs: schedule.RUNNING_SILENT_MS })]);
  assert.equal(commands[0].args.includes(BOUNDED), true, `expected the bounded.js wrapper: ${JSON.stringify(commands[0])}`);
  assert.deepEqual(commands[0].args.slice(-2), ['bash', world.gatePath]);
  // The deadline the wrapper is handed is the scheduler's own silence ceiling, and caffeinate -i
  // stays OUTSIDE it on darwin (it holds the sleep assertion while its child runs).
  assert.deepEqual(schedule.gateCommand(world.gatePath, 'darwin', { deadlineMs: schedule.RUNNING_SILENT_MS }), {
    command: 'caffeinate', args: ['-i', process.execPath, BOUNDED, '--deadline-ms', String(schedule.RUNNING_SILENT_MS), '--', 'bash', world.gatePath],
  });
  // The nightly Linux-host portability contract: no sleep inhibitor on Linux.
  assert.deepEqual(schedule.gateCommand(world.gatePath, 'linux', { deadlineMs: schedule.RUNNING_SILENT_MS }), {
    command: process.execPath, args: [BOUNDED, '--deadline-ms', String(schedule.RUNNING_SILENT_MS), '--', 'bash', world.gatePath],
  });
  // A caller that names no deadline keeps the earlier command shape exactly.
  assert.deepEqual(schedule.gateCommand(world.gatePath, 'darwin'), { command: 'caffeinate', args: ['-i', 'bash', world.gatePath] });
  assert.deepEqual(schedule.gateCommand(world.gatePath, 'linux'), { command: 'bash', args: [world.gatePath] });

  const attemptsPath = path.join(world.paths.root, schedule.ATTEMPTS_FILE);
  const healthPath = path.join(world.paths.root, schedule.HEALTH_FILE);
  assert.equal(mode(world.paths.root), 0o700);
  assert.equal(mode(attemptsPath), 0o600);
  assert.equal(mode(healthPath), 0o600);
  assert.deepEqual(readJson(healthPath), {
    schema: 1, atMs: nowMs, state: 'stale', detail: 'no nightly receipt yet', runId: null,
    lastVerdict: null, lastFinishedAtMs: null, nextEligible: nowMs,
  });
  // attempts.jsonl: one started row and one finished row per attempt, each naming the load
  // the night was admitted under.
  assert.deepEqual(fs.readFileSync(attemptsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    { startedAtMs: nowMs, finishedAtMs: null, exitCode: null, load1: 0, ncpu: 1 },
    { startedAtMs: nowMs, finishedAtMs: nowMs, exitCode: 0, load1: 0, ncpu: 1 },
  ]);
  // The reader collapses the two rows of one attempt into one record.
  assert.deepEqual(schedule.readAttempts(attemptsPath), [{ startedAtMs: nowMs, finishedAtMs: nowMs, exitCode: 0 }]);

  // The scheduler never writes receipts, and an unlearned night is retried up to 3 times.
  assert.deepEqual(fs.readdirSync(world.paths.receiptsDir), []);
  assert.equal(fs.existsSync(world.paths.lastRunPath), false);
  assert.equal(run(at(4, 30)).action, 'run');
  assert.equal(readJson(healthPath).state, 'stale');
  assert.equal(run(at(5, 0)).action, 'run');
  const parked = run(at(5, 30));
  assert.equal(parked.action, 'skip');
  assert.equal(parked.reason, 'attempts-exhausted');
  assert.equal(schedule.readAttempts(attemptsPath).length, 3);
  assert.deepEqual(fs.readdirSync(world.paths.receiptsDir), []);
  // Lists "no receipt -> stale" before "3 attempts, none terminal -> stuck", so a
  // night that never produced a receipt reads stale (both states alert; see report).
  assert.equal(readJson(healthPath).state, 'stale');
  assert.equal(readJson(healthPath).nextEligible, at(3, 30, DAY + 1));

  // A satisfied night stops running and points nextEligible at the next window.
  writeReceipt(world.paths, 'run-pass-1', 'PASS', at(5, 45));
  const satisfied = run(at(6, 0));
  assert.equal(satisfied.action, 'skip');
  assert.equal(satisfied.reason, 'satisfied');
  assert.equal(readJson(healthPath).state, 'ok');
  assert.equal(readJson(healthPath).runId, 'run-pass-1');
  assert.equal(readJson(healthPath).lastVerdict, 'PASS');
  assert.equal(readJson(healthPath).lastFinishedAtMs, at(5, 45));
  assert.equal(readJson(healthPath).nextEligible, at(3, 30, DAY + 1));
});

test('CLI: `nightly-schedule.js tick` runs caffeinate -i bash on its own bin-dir sibling gate, discards gate stdout and keeps stderr', (t) => {
  const world = fixture(t, { copyBin: true });
  const marker = path.join(world.root, 'gate.marker');
  fs.writeFileSync(path.join(world.root, BIN_DIR_NAME, 'nightly-gate.sh'),
    `#!/bin/bash\necho GATE-STDOUT\necho GATE-STDERR >&2\nprintf 'ran\\n' > '${marker}'\nexit 0\n`);
  // The real CLI reads the real host load, and between 03:30 and 07:30 local a
  // busy host defers the night (exactly when launchd runs this job). This case asserts the
  // gate really ran, so it pins the host to idle in the child by patching node:os before the
  // CLI loads -- no product flag is involved, this is test scaffolding only.
  const idleHost = path.join(world.worldRoot, 'idle-host.js');
  fs.writeFileSync(idleHost, "require('node:os').loadavg = () => [0, 0, 0];\n");
  const run = (args) => spawnSync(process.execPath, ['--require', idleHost, path.join(world.root, BIN_DIR_NAME, 'nightly-schedule.js'), ...args], {
    cwd: world.root, encoding: 'utf8', env: sanitizedGitEnv({ ...process.env, HOME: world.home }),
  });

  const result = run(['tick']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ran\n', 'the real gate spawn (caffeinate on macOS, bash on Linux) ran the stub gate');
  assert.doesNotMatch(result.stdout, /GATE-STDOUT/);
  assert.match(result.stderr, /GATE-STDERR/);
  assert.match(result.stdout, /"action":"run"/);
  assert.equal(mode(path.join(world.paths.root, schedule.HEALTH_FILE)), 0o600);
  assert.equal(readJson(path.join(world.paths.root, schedule.HEALTH_FILE)).state, 'stale');

  // Through the CLI: a live holder makes the tick print skip:running and exit 0.
  const lockDir = path.join(world.paths.root, schedule.LOCK_DIRECTORY);
  fs.mkdirSync(lockDir, { mode: 0o700 });
  fs.writeFileSync(path.join(lockDir, 'pid'), `${process.pid}\n`, { mode: 0o600 });
  const skipped = run(['tick']);
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.equal(skipped.stdout.trim(), 'skip:running');
  fs.rmSync(lockDir, { recursive: true, force: true });

  const usage = run(['nope']);
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /usage: nightly-schedule\.js tick/);
  assert.equal(run(['tick', 'extra']).status, 1);
  assert.equal(run(['tick', '--dry-run', 'extra']).status, 1);
});

test('tick truncates a launchd log above 5 MB at start and ignores missing logs', (t) => {
  const world = fixture(t);
  assert.equal(schedule.LOG_TRUNCATE_BYTES, 5 * 1024 * 1024);
  const logDir = path.join(world.worldRoot, 'logs');
  fs.mkdirSync(logDir);
  const big = path.join(logDir, 'launchd.out.log');
  const small = path.join(logDir, 'launchd.err.log');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, schedule.LOG_TRUNCATE_BYTES + 1);
  fs.writeFileSync(small, 'kept\n');

  assert.deepEqual(schedule.truncateLogs(logDir), [big]);
  assert.equal(fs.statSync(big).size, 0);
  assert.equal(fs.readFileSync(small, 'utf8'), 'kept\n', 'a log below the ceiling is left alone');
  assert.deepEqual(schedule.truncateLogs(path.join(world.worldRoot, 'absent')), []);

  fs.truncateSync(big, schedule.LOG_TRUNCATE_BYTES + 1);
  const result = schedule.tick({ paths: world.paths, gatePath: world.gatePath, spawn: () => ({ exitCode: 0 }), notify: () => {}, logDirectory: logDir });
  assert.deepEqual(result.truncated, [big]);
  assert.equal(fs.statSync(big).size, 0);
});

// --- Notification dedupe -----------------------------------------------------

test('one banner per (state, runId) per 24h, a new key or a new day notifies again, a throwing notifier never fails the tick', (t) => {
  const world = fixture(t);
  const atMs = at(5, 0);
  const deliveries = [];
  const run = (nowMs, notify = (alert) => deliveries.push(alert)) => schedule.tick({
    paths: world.paths, gatePath: world.gatePath, now: () => nowMs, spawn: () => ({ exitCode: 0 }), notify, ...IDLE_HOST,
  });

  writeReceipt(world.paths, 'run-red-1', 'FAIL', at(4, 0));
  const first = run(atMs);
  assert.equal(first.alerted, true);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].state, 'red');
  assert.equal(deliveries[0].key, 'red|run-red-1');
  assert.deepEqual(readJson(path.join(world.paths.root, schedule.ALERTED_FILE)), { schema: 1, key: 'red|run-red-1', atMs });

  const second = run(atMs + 30 * 60000);
  assert.equal(second.alerted, false);
  assert.equal(deliveries.length, 1, 'the same key inside 24h notifies once');

  const nextDay = run(atMs + 24 * HOUR + 1);
  assert.equal(nextDay.alerted, true);
  assert.equal(deliveries.length, 2, 'the same key after 24h notifies again');
  assert.equal(readJson(path.join(world.paths.root, schedule.ALERTED_FILE)).atMs, atMs + 24 * HOUR + 1);

  writeReceipt(world.paths, 'run-red-2', 'FAIL', at(4, 30));
  const different = run(atMs + 24 * HOUR + 2);
  assert.equal(different.alerted, true);
  assert.equal(deliveries.length, 3, 'a different runId is a different key');
  assert.equal(deliveries[2].key, 'red|run-red-2');

  writeReceipt(world.paths, 'run-pass-2', 'PASS', at(4, 45, DAY + 1));
  const healthy = run(atMs + 24 * HOUR + 3);
  assert.equal(healthy.state, 'ok');
  assert.equal(healthy.alerted, false);
  assert.equal(deliveries.length, 3, 'ok never notifies');

  writeReceipt(world.paths, 'run-red-3', 'FAIL', at(4, 50, DAY + 1));
  const throwing = run(atMs + 24 * HOUR + 4, () => { throw new Error('osascript is not available'); });
  assert.equal(throwing.status, 'ok');
  assert.equal(throwing.alerted, false);
  assert.deepEqual(readJson(path.join(world.paths.root, schedule.HEALTH_FILE)).state, 'red');
});

test('the notifier is an injected parameter and the default one shells out to osascript without a TTY', () => {
  const source = fs.readFileSync(path.join(REPO, BIN_DIR_NAME, 'nightly-schedule.js'), 'utf8');
  assert.match(source, /function notifyMacOS\(/);
  assert.match(source, /spawnSync\('osascript', \['-e', script\]/);
  assert.doesNotMatch(source, /process\.env\.[A-Z]/);
});

// --- The status CLI surfaces scheduler health ----------------------------------

test('nightly-receipt-status.js also prints health.json state and age and flags a silent scheduler', (t) => {
  const world = fixture(t, { copyBin: true });
  const project = path.join(world.root, 'packages', 'ctm');
  fs.mkdirSync(path.join(project, 'tests', 'rendering'), { recursive: true });
  fs.mkdirSync(path.join(project, 'node_modules', 'playwright'), { recursive: true });
  fs.writeFileSync(path.join(project, 'tests', 'rendering', 'playwright.config.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(project, 'node_modules', 'playwright', 'package.json'), JSON.stringify({ name: 'playwright', version: '1.0.0', bin: 'cli.js' }));
  fs.writeFileSync(path.join(project, 'node_modules', 'playwright', 'cli.js'), '// fixture\n');
  git(world.root, ['add', '.']);
  git(world.root, ['commit', '--quiet', '-m', 'playwright fixture']);
  const run = () => spawnSync(process.execPath, [path.join(world.root, BIN_DIR_NAME, 'nightly-receipt-status.js')], {
    cwd: world.root, encoding: 'utf8', env: sanitizedGitEnv({ ...process.env, HOME: world.home }),
  });
  const healthPath = path.join(world.paths.root, schedule.HEALTH_FILE);

  // No health.json yet: the scheduler has never ticked.
  const silent = run();
  assert.equal(silent.status, 1, 'receipt validity still owns the exit code');
  assert.match(silent.stdout, /\[nightly-receipt\] stale verdict=missing/);
  assert.match(silent.stdout, /\[nightly-health\] state=missing age=unknown scheduler silent/);

  fs.writeFileSync(healthPath, JSON.stringify({ schema: 1, atMs: Date.now() - 5 * 60000, state: 'ok', detail: 'nightly run passed', runId: 'run-x' }), { mode: 0o600 });
  const live = run();
  assert.equal(live.status, 1);
  assert.match(live.stdout, /\[nightly-health\] state=ok age=5m scheduler live/);

  fs.writeFileSync(healthPath, JSON.stringify({ schema: 1, atMs: Date.now() - 3 * HOUR, state: 'red', detail: 'failed', runId: 'run-y' }), { mode: 0o600 });
  const old = run();
  assert.match(old.stdout, /state=red age=3h0m scheduler silent/);

  // A run in flight suppresses launchd's own ticks, so the CLI reports it as running (with
  // the process age) rather than silent, and only past the doubled ceiling as silent.
  const startedAtMs = Date.now() - 3 * HOUR;
  fs.writeFileSync(healthPath, JSON.stringify({ schema: 1, atMs: startedAtMs, state: 'stale', detail: 'no nightly receipt yet', runId: null, running: { startedAtMs } }), { mode: 0o600 });
  const inFlight = run();
  assert.match(inFlight.stdout, /state=stale age=3h0m scheduler running \(gate started 3h0m ago\)/);

  const longStartedAtMs = Date.now() - 9 * HOUR;
  fs.writeFileSync(healthPath, JSON.stringify({ schema: 1, atMs: longStartedAtMs, state: 'stale', detail: 'no nightly receipt yet', runId: null, running: { startedAtMs: longStartedAtMs } }), { mode: 0o600 });
  const abandoned = run();
  assert.match(abandoned.stdout, /state=stale age=9h0m scheduler silent \(> 8h0m without a tick\)/);
});

// --- readHealthSummary is the one parse + silence rule --------------------------

test('readHealthSummary parses health.json, rejects unknown shapes, and flags silence past 2h', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-health-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, schedule.HEALTH_FILE);
  const nowMs = at(6, 0);
  assert.equal(schedule.SCHEDULER_SILENT_MS, 2 * HOUR);
  assert.equal(schedule.RUNNING_SILENT_MS, 8 * HOUR);

  // Missing file: nothing has ever ticked.
  assert.deepEqual(schedule.readHealthSummary(root, nowMs), { health: null, ageMs: null, silent: true, running: null, deferred: null });

  // Malformed JSON, a non-object document, a foreign schema, a non-string state, and a
  // non-integer atMs all read as "no health" rather than throwing into the briefing.
  for (const text of ['{not json', 'null', '[]', JSON.stringify({ schema: 2, atMs: nowMs - 60000, state: 'ok' }),
    JSON.stringify({ schema: 1, atMs: nowMs - 60000, state: 7 }), JSON.stringify({ schema: 1, atMs: 1.5, state: 'ok' })]) {
    fs.writeFileSync(file, text, { mode: 0o600 });
    assert.deepEqual(schedule.readHealthSummary(root, nowMs), { health: null, ageMs: null, silent: true, running: null, deferred: null }, `rejects ${text}`);
  }

  const fresh = { schema: 1, atMs: nowMs - 5 * 60000, state: 'ok', detail: 'nightly run passed', runId: 'run-x' };
  fs.writeFileSync(file, JSON.stringify(fresh), { mode: 0o600 });
  const live = schedule.readHealthSummary(root, nowMs);
  assert.deepEqual(live.health, fresh);
  assert.equal(live.ageMs, 5 * 60000);
  assert.equal(live.silent, false);
  assert.equal(live.deferred, null, 'a health.json without a deferral reads null');

  // The deferral record is validated like `running` -- a malformed one is null.
  const deferral = { sinceMs: nowMs - 60000, load1: 31.4, ncpu: 16 };
  fs.writeFileSync(file, JSON.stringify({ ...fresh, deferred: deferral }), { mode: 0o600 });
  assert.deepEqual(schedule.readHealthSummary(root, nowMs).deferred, deferral);
  for (const deferred of [{ sinceMs: 1.5, load1: 1, ncpu: 16 }, { sinceMs: nowMs, load1: Infinity, ncpu: 16 },
    { sinceMs: nowMs, load1: 1, ncpu: 1.5 }, null, 'busy']) {
    fs.writeFileSync(file, JSON.stringify({ ...fresh, deferred }), { mode: 0o600 });
    assert.equal(schedule.readHealthSummary(root, nowMs).deferred, null, `rejects deferred ${JSON.stringify(deferred)}`);
  }
  // A deferral is a normal tick that stood down, so the scheduler is not silent.
  fs.writeFileSync(file, JSON.stringify({ ...fresh, deferred: deferral }), { mode: 0o600 });
  assert.equal(schedule.readHealthSummary(root, nowMs).silent, false);

  // The ceiling is strict: exactly 2h is still live, 2h plus a millisecond is silent.
  fs.writeFileSync(file, JSON.stringify({ ...fresh, atMs: nowMs - 2 * HOUR }), { mode: 0o600 });
  assert.equal(schedule.readHealthSummary(root, nowMs).silent, false);
  fs.writeFileSync(file, JSON.stringify({ ...fresh, atMs: nowMs - 2 * HOUR - 1 }), { mode: 0o600 });
  assert.equal(schedule.readHealthSummary(root, nowMs).silent, true);

  // Older than 2h: the state is still reported, the silence flag is what the caller acts on.
  fs.writeFileSync(file, JSON.stringify({ ...fresh, atMs: nowMs - 3 * HOUR, state: 'red' }), { mode: 0o600 });
  const stale = schedule.readHealthSummary(root, nowMs);
  assert.equal(stale.health.state, 'red');
  assert.equal(stale.ageMs, 3 * HOUR);
  assert.equal(stale.silent, true);
  assert.equal(stale.running, null);

  // A run in flight (launchd misses interval firings while the job runs) is not silent until
  // the doubled RUNNING_SILENT_MS ceiling is crossed.
  const runningAt = nowMs - 3 * HOUR;
  fs.writeFileSync(file, JSON.stringify({ ...fresh, atMs: runningAt, running: { startedAtMs: runningAt } }), { mode: 0o600 });
  const inFlight = schedule.readHealthSummary(root, nowMs);
  assert.deepEqual(inFlight.running, { startedAtMs: runningAt });
  assert.equal(inFlight.ageMs, 3 * HOUR);
  assert.equal(inFlight.silent, false);
  fs.writeFileSync(file, JSON.stringify({ ...fresh, atMs: nowMs - 8 * HOUR, running: { startedAtMs: nowMs - 8 * HOUR } }), { mode: 0o600 });
  assert.equal(schedule.readHealthSummary(root, nowMs).silent, false, 'exactly 8h in flight is still running');
  fs.writeFileSync(file, JSON.stringify({ ...fresh, atMs: nowMs - 9 * HOUR, running: { startedAtMs: nowMs - 9 * HOUR } }), { mode: 0o600 });
  assert.equal(schedule.readHealthSummary(root, nowMs).silent, true, '9h in flight is past the doubled ceiling');

  // A malformed running record is ignored, so the 2h ceiling applies again.
  fs.writeFileSync(file, JSON.stringify({ ...fresh, atMs: nowMs - 3 * HOUR, running: { startedAtMs: 'nope' } }), { mode: 0o600 });
  const malformedRunning = schedule.readHealthSummary(root, nowMs);
  assert.equal(malformedRunning.running, null);
  assert.equal(malformedRunning.silent, true);
});

// --- The in-flight stamp (launchd drops interval firings while the job runs) ---

test('a run stamps running.startedAtMs before the gate and clears it afterwards', (t) => {
  const world = fixture(t);
  const healthPath = path.join(world.paths.root, schedule.HEALTH_FILE);
  const attemptsPath = path.join(world.paths.root, schedule.ATTEMPTS_FILE);
  const attempts = [
    at(4, 0),   // tick entry
    at(4, 1),   // startedAtMs
    at(4, 30),  // gate finished
    at(5, 0),   // post-run health stamp
  ];
  let index = 0;
  const during = [];
  const result = schedule.tick({
    paths: world.paths, gatePath: world.gatePath,
    now: () => attempts[Math.min(index++, attempts.length - 1)],
    spawn: () => {
      during.push({ health: readJson(healthPath), attempt: JSON.parse(fs.readFileSync(attemptsPath, 'utf8').trim().split('\n').pop()) });
      return { exitCode: 0 };
    },
    notify: () => {}, ...IDLE_HOST,
  });

  assert.equal(result.action, 'run');
  assert.equal(during.length, 1);
  // The health stamp and the attempt row name the same start instant.
  assert.deepEqual(during[0].health.running, { startedAtMs: at(4, 1) });
  assert.equal(during[0].attempt.startedAtMs, during[0].health.running.startedAtMs);
  assert.equal(during[0].attempt.finishedAtMs, null, 'the attempt row is written before the spawn');
  assert.equal(during[0].health.atMs, at(4, 1));
  assert.equal(during[0].health.nextEligible, at(4, 1));
  assert.equal(during[0].health.state, 'stale');
  assert.equal(schedule.readHealthSummary(world.paths.root, at(4, 30)).running, null, 'the pre-run file is gone by the time the gate returns');

  // The post-run write replaces it and never carries `running`.
  const after = readJson(healthPath);
  assert.equal(Object.hasOwn(after, 'running'), false);
  assert.equal(after.atMs, at(5, 0));
  assert.equal(schedule.readHealthSummary(world.paths.root, at(5, 1)).running, null);

  // A skip tick writes no pre-run stamp at all.
  writeReceipt(world.paths, 'run-pass-2', 'PASS', at(4, 45));
  index = 0;
  const skipped = schedule.tick({
    paths: world.paths, gatePath: world.gatePath, now: () => at(6, 0),
    spawn: () => { throw new Error('a satisfied night must not spawn a gate'); },
    notify: () => {},
  });
  assert.equal(skipped.action, 'skip');
  assert.equal(Object.hasOwn(readJson(healthPath), 'running'), false);
});

// --- Admission through tick ----------------------------------------------

test('a busy host defers the tick with no spawn and no attempt row, keeps the first sinceMs, and admits the night once idle', (t) => {
  const world = fixture(t);
  const attemptsPath = path.join(world.paths.root, schedule.ATTEMPTS_FILE);
  const healthPath = path.join(world.paths.root, schedule.HEALTH_FILE);
  let spawns = 0;
  const run = (nowMs, load1) => schedule.tick({
    paths: world.paths, gatePath: world.gatePath, now: () => nowMs,
    spawn: (command) => { spawns += 1; return { exitCode: 0, command }; },
    notify: () => {}, loadavg: () => load1, cpus: () => 16,
  });

  // 04:00 on a 16-CPU host at load 24 is exactly the macOS batch(1) ceiling: defer.
  const first = run(at(4, 0), 24);
  assert.equal(first.status, 'ok');
  assert.equal(first.action, 'skip');
  assert.equal(first.reason, 'host-busy');
  assert.equal(spawns, 0, 'a deferred night never spawns the gate');
  assert.equal(fs.existsSync(attemptsPath), false, 'a deferral is not an attempt');
  assert.equal(schedule.readAttempts(attemptsPath).length, 0, 'the retry budget is untouched by a deferral');
  assert.deepEqual(readJson(healthPath).deferred, { sinceMs: at(4, 0), load1: 24, ncpu: 16 });
  assert.equal(readJson(healthPath).nextEligible, at(4, 0) + 30 * 60000, 'a deferral points at the next 30-min tick, not the next window');
  // The status CLI and the briefing read the same record.
  const waiting = schedule.readHealthSummary(world.paths.root, at(4, 1));
  assert.deepEqual(waiting.deferred, { sinceMs: at(4, 0), load1: 24, ncpu: 16 });
  assert.equal(waiting.silent, false);

  // A second busy tick keeps the first sinceMs: the night has been waiting since 04:00.
  const second = run(at(4, 30), 30);
  assert.equal(second.reason, 'host-busy');
  assert.equal(spawns, 0);
  assert.deepEqual(readJson(healthPath).deferred, { sinceMs: at(4, 0), load1: 30, ncpu: 16 });
  assert.equal(readJson(healthPath).nextEligible, at(4, 30) + 30 * 60000);
  assert.equal(fs.existsSync(attemptsPath), false);

  // An idle host admits the night, and the attempt rows name the load it was admitted under.
  const admitted = run(at(5, 0), 1);
  assert.equal(admitted.action, 'run');
  assert.equal(admitted.reason, 'due');
  assert.equal(spawns, 1);
  assert.deepEqual(fs.readFileSync(attemptsPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    { startedAtMs: at(5, 0), finishedAtMs: null, exitCode: null, load1: 1, ncpu: 16 },
    { startedAtMs: at(5, 0), finishedAtMs: at(5, 0), exitCode: 0, load1: 1, ncpu: 16 },
  ]);
  assert.equal(Object.hasOwn(readJson(healthPath), 'deferred'), false, 'an admitted night clears the deferral');
  assert.equal(schedule.readHealthSummary(world.paths.root, at(5, 1)).deferred, null);
  assert.equal(readJson(healthPath).nextEligible, at(5, 0));

  // Once past the deadline the same busy host runs the night anyway (never a skipped night).
  const late = run(at(3, 30) + schedule.ADMISSION_DEADLINE_MS, 398);
  assert.equal(late.action, 'run');
  assert.equal(late.reason, 'due');
  assert.equal(spawns, 2);
  assert.equal(Object.hasOwn(readJson(healthPath), 'deferred'), false);
});

// --- abuse meta-test ----------------------------------------------------------------

test('abuse: 1,000 ticks over a simulated week never exceed 3 attempts per window and settle every window they touch', () => {
  const TICK_MS = 10 * 60000;
  const TICKS = 1000;
  let seed = 0x5eed1234;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

  // The machine sleeps and reboots: ticks are simply lost. Runs take real wall time,
  // so a tick that arrives while the gate runs is skipped by the lock.
  const startMs = dayMs(DAY);
  const ticks = [];
  for (let cursor = startMs; ticks.length < TICKS; cursor += TICK_MS) {
    if (random() < 0.12) continue;
    ticks.push(cursor);
  }
  const span = ticks[ticks.length - 1] - ticks[0];
  assert.ok(span >= 7 * 24 * HOUR - 24 * HOUR, `simulation spans ${span / HOUR}h`);

  const attempts = [];
  const events = [];
  let last = null;
  let runningUntilMs = -Infinity;
  const tally = { PASS: 0, FAIL: 0, INCONCLUSIVE: 0 };
  for (const nowMs of ticks) {
    if (nowMs < runningUntilMs) { events.push({ nowMs, action: 'skip', reason: 'running' }); continue; }
    const decision = schedule.decide({ nowMs, last, attempts });
    if (decision.action === 'skip') {
      events.push({ nowMs, action: 'skip', reason: decision.reason });
      continue;
    }
    attempts.push({ startedAtMs: nowMs, finishedAtMs: null, exitCode: null });
    const roll = random();
    const verdict = roll < 0.25 ? 'PASS' : roll < 0.4 ? 'FAIL' : 'INCONCLUSIVE';
    const finishedAtMs = nowMs + (3 + Math.floor(random() * 17)) * 60000;
    runningUntilMs = finishedAtMs;
    if (verdict !== 'INCONCLUSIVE') last = { finishedAtMs, verdict, runId: `run-${attempts.length}` };
    tally[verdict] += 1;
    events.push({ nowMs, action: 'run', verdict });
    // health() must stay total over every reachable state.
    const state = schedule.health({ nowMs: finishedAtMs + 1, last, attempts }).state;
    assert.ok(['ok', 'red', 'stale', 'stuck'].includes(state), state);
  }
  assert.equal(ticks.length, 1000);
  assert.ok(tally.PASS + tally.FAIL + tally.INCONCLUSIVE >= 12, `the simulation barely ran: ${JSON.stringify(tally)}`);
  assert.ok(tally.PASS + tally.FAIL >= 3, `no terminal verdict was ever produced: ${JSON.stringify(tally)}`);
  assert.ok(tally.INCONCLUSIVE >= 3, `no night needed a retry: ${JSON.stringify(tally)}`);

  const windows = new Map();
  for (const event of events) {
    const start = schedule.windowStart(event.nowMs);
    if (!windows.has(start)) windows.set(start, []);
    windows.get(start).push(event);
  }
  assert.ok(windows.size >= 7, `${windows.size} windows simulated`);

  for (const [start, windowEvents] of windows) {
    const runs = windowEvents.filter(event => event.action === 'run');
    assert.ok(runs.length <= schedule.MAX_ATTEMPTS_PER_WINDOW, `window ${new Date(start).toISOString()} ran ${runs.length} times`);
    const satisfied = runs.filter(event => event.verdict !== 'INCONCLUSIVE');
    assert.ok(satisfied.length <= 1, `window ${new Date(start).toISOString()} produced ${satisfied.length} terminal runs`);
    // A window with a tick after its last attempt is settled: satisfied, or parked by
    // the attempt ceiling. Anything else would mean a 30-min tick loop re-running a
    // night it already gave up on.
    const lastRun = runs[runs.length - 1];
    if (lastRun) {
      const afterLastRun = windowEvents.filter(event => event.nowMs > lastRun.nowMs);
      if (afterLastRun.length) {
        assert.ok(runs.length === schedule.MAX_ATTEMPTS_PER_WINDOW || lastRun.verdict !== 'INCONCLUSIVE',
          `window ${new Date(start).toISOString()} is neither satisfied nor attempts-exhausted after ${runs.length} runs`);
      }
    }
    // A satisfied night is never re-run, however many ticks remain in its window.
    if (satisfied.length === 1) {
      const afterTerminal = runs.filter(event => event.nowMs > satisfied[0].nowMs);
      assert.equal(afterTerminal.length, 0, `window ${new Date(start).toISOString()} ran again after a terminal receipt`);
    }
  }
  const atCeiling = [...windows.values()].filter(windowEvents => windowEvents.filter(event => event.action === 'run').length === schedule.MAX_ATTEMPTS_PER_WINDOW);
  assert.ok(atCeiling.length >= 1, 'no simulated night ever reached the attempt ceiling');
});

// --- readLastReceipt -----------------------------------------------------------

test('readLastReceipt returns any verdict through the shared pointer and null when there is nothing', (t) => {
  const world = fixture(t);
  const empty = api.readLastReceipt(world.paths);
  assert.equal(empty.receipt, null);
  assert.equal(empty.receiptPath, undefined);
  assert.ok(empty.errors.length > 0);

  for (const verdict of ['PASS', 'FAIL', 'INCONCLUSIVE']) {
    const runId = `run-${verdict.toLowerCase()}`;
    const written = writeReceipt(world.paths, runId, verdict, at(4, 0));
    const found = api.readLastReceipt(world.paths);
    assert.deepEqual(found.errors, []);
    assert.equal(found.receiptPath, written.receiptPath);
    assert.equal(found.receipt.runId, runId);
    assert.equal(found.receipt.verdict, verdict, 'readLastReceipt does not filter by verdict');
  }
  // An explicit path bypasses the pointer, same as readReceipt.
  const explicit = api.readLastReceipt(world.paths, path.join(world.paths.receiptsDir, 'run-pass.json'));
  assert.equal(explicit.receipt.verdict, 'PASS');
  assert.ok(api.readLastReceipt(world.paths, path.join(world.worldRoot, 'nope.json')).errors.length > 0);
});

// Fixture Git maintenance: a fixture `git commit` spawns a detached
// `git maintenance run --auto` child that keeps repacking the fixture's .git/objects after
// the test has finished with the directory -- the landing queue lost that race as ENOTEMPTY
// on .git/objects/info/packs. The fixture disarms it with a repo-local `maintenance.auto
// false`; this proves the real command spawns no such child (a config mirror could not).
test('fixture Git commits spawn no automatic `git maintenance run` child', (t) => {
  const world = fixture(t);
  const tracePath = path.join(world.worldRoot, 'git-trace2.jsonl');
  fs.appendFileSync(path.join(world.root, 'tracked'), 'next\n');
  execFileSync('git', ['-C', world.root, 'commit', '--quiet', '-am', 'next'], {
    encoding: 'utf8', env: { ...sanitizedGitEnv(), GIT_TRACE2_EVENT: tracePath },
  });
  const events = fs.readFileSync(tracePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const maintenance = events.filter((event) => event.event === 'child_start'
    && Array.isArray(event.argv) && event.argv.includes('maintenance') && event.argv.includes('run'));
  assert.deepEqual(maintenance, [], `a fixture commit must not spawn a background maintenance writer: ${JSON.stringify(maintenance)}`);
});

// The Memda morning briefing's Nightly Gate section (packages/agent/skills/_bundled/
// morning-briefing/nightly-section.js). Block-scoped so its fixtures cannot collide with the
// scheduler tests above; kept in this file to respect the memda test-file-count ceiling.
{
  // The "Nightly Gate" section of
  // the Memda morning briefing. Unit tier: no child
  // processes, no git, no real HOME, no brain -- every dependency arrives through the
  // `loadNightly` seam, and run.js is only ever read as text (requiring it opens the brain DB).

  // The briefing skill is a `personal`-routed file (the export routing registry's removed-1 rule), so
  // the memda-oss export does not carry it. This file must still LOAD there -- a top-level require
  // that throws would take every scheduler test above down with it -- so the block is dispatched on
  // the module being present and registers one honest skip when it is not. The `export: optional`
  // marker is the isolation lint's own spelling for exactly this guarded shape (a relative require
  // into another destination inside a `try`), so this file's routing to `oss` stays a clean tree.
  const BRIEFING_SKILL = (() => {
    try { return require('../packages/agent/skills/_bundled/morning-briefing/nightly-section'); } // export: optional (the morning-briefing nightly section is personal-routed; memda-oss ships no such file, so the block above registers one honest skip)
    catch (error) { if (error && error.code === 'MODULE_NOT_FOUND') return null; throw error; /* rethrow: a broken briefing skill is not a missing one */ }
  })();
  if (!BRIEFING_SKILL) {
    test('the morning-briefing nightly section (this tree does not carry the personal-routed skill)', { skip: 'the morning-briefing skill is personal-routed and absent from this tree (memda-oss export)' }, () => {});
  } else {
  const { buildNightlySection } = BRIEFING_SKILL;

  const NOW = new Date(2026, 9, 16, 8, 0, 0, 0).getTime();
  const HOUR = 3600000;
  const HEADING = '## 🧪 Nightly Gate\n\n';
  // Resolve the briefing source through the canonical repository layout.
  const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
  const briefingDir = path.join(REPO, projectDirs(REPO)[NAME_TO_PROJECT.get('memda')], 'skills', '_bundled', 'morning-briefing');
  const RUN_JS = path.join(briefingDir, 'run.js');
  const SECTION_JS = path.join(briefingDir, 'nightly-section.js');

  function localTime(ms) {
    return new Date(ms).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  }

  /** A fake loadNightly whose summary follows the readHealthSummary contract. */
  function nightly({ health = null, receipt = null, deferred = null } = {}) {
    return () => ({
      resolveNightlyPaths: () => ({ root: '/fake/nightly/root' }),
      readLastReceipt: () => ({ receipt }),
      readHealthSummary: () => {
        const running = health && health.running && Number.isSafeInteger(health.running.startedAtMs) ? health.running : null;
        const ceiling = running ? 8 * HOUR : 2 * HOUR;
        return { health, ageMs: health ? NOW - health.atMs : null, silent: !health || NOW - health.atMs > ceiling, running, deferred };
      },
    });
  }

  function healthOf(state, { atMs = NOW - 5 * 60000, detail = `${state} detail`, runId = 'run-x' } = {}) {
    return { schema: 1, atMs, state, detail, runId, lastVerdict: null, lastFinishedAtMs: null, nextEligible: atMs };
  }

  function build(options) { return buildNightlySection({ nowMs: NOW, ...options }); }

  function assertOneStatusLine(section) {
    assert.ok(section.startsWith(HEADING), `section starts with the heading: ${JSON.stringify(section.slice(0, 40))}`);
    const lines = section.slice(HEADING.length).trimEnd().split('\n');
    assert.equal(lines.length, 1, `exactly one status line: ${JSON.stringify(lines)}`);
    return lines[0];
  }

  test('a tree without bin/nightly-* (create-memda install) produces no section', () => {
    const missing = () => { throw Object.assign(new Error("Cannot find module '/repo/nightly-receipt.js'"), { code: 'MODULE_NOT_FOUND' }); };
    assert.equal(build({ loadNightly: missing }), null);
  });

  test('a silent scheduler (no health.json at all) tells the owner to reinstall', () => {
    const line = assertOneStatusLine(build({ loadNightly: nightly({ health: null }) }));
    assert.equal(line, '⚠️ **Nightly scheduler is silent** — no tick for over 2 h (or never). Reinstall: `bash tools/install-nightly-schedule.sh`');
  });

  test('a silent scheduler with an old health.json also reports the last state', () => {
    const line = assertOneStatusLine(build({ loadNightly: nightly({ health: healthOf('red', { atMs: NOW - 3 * HOUR }) }) }));
    assert.equal(line, '⚠️ **Nightly scheduler is silent** — no tick for over 2 h (or never). Reinstall: `bash tools/install-nightly-schedule.sh`; last state: red');
  });

  test('a fresh ok health renders one line', () => {
    const line = assertOneStatusLine(build({ loadNightly: nightly({ health: healthOf('ok', { detail: 'nightly run passed (run-a)' }) }) }));
    assert.equal(line, '✅ Nightly gate OK — nightly run passed (run-a)');
  });

  test('a run in flight says the gate is running, not silent', () => {
    const startedAtMs = NOW - 20 * 60000;
    const line = assertOneStatusLine(build({
      loadNightly: nightly({ health: { ...healthOf('ok', { atMs: startedAtMs }), running: { startedAtMs } } }),
    }));
    assert.equal(line, `⏳ Nightly gate running — started ${localTime(startedAtMs)}`);
  });

  // A night the host load is holding back is reported as waiting, with the load
  // it is waiting on and the deadline that admits it regardless.
  test('a deferred (host-busy) night renders one line naming the load and the deadline', () => {
    const sinceMs = NOW - 30 * 60000;
    const line = assertOneStatusLine(build({
      loadNightly: nightly({
        health: healthOf('stale', { atMs: sinceMs, detail: 'no nightly receipt yet' }),
        deferred: { sinceMs, load1: 31.4, ncpu: 16 },
      }),
    }));
    // The deferral does not hide last night's verdict: it rides along on the same line.
    assert.equal(line, `⏳ Nightly gate deferred — host busy (load 31.4 on 16 CPUs) since ${localTime(sinceMs)}; runs by 07:30 regardless; last: 🟡 **Nightly gate stale** — no nightly receipt yet`);
  });

  // The briefing runs ~07:00, before the 07:30 deadline, i.e. exactly when a night
  // is most likely deferred. A red previous night must still be visible that morning.
  test('a deferred night still reports the previous night, so a red gate is not hidden', () => {
    const sinceMs = NOW - 2 * HOUR;
    const finishedAtMs = NOW - 5 * HOUR;
    const failures = ['suite 1 failed', 'suite 2 failed'];
    const line = assertOneStatusLine(build({
      loadNightly: nightly({
        health: healthOf('red', { runId: 'run-red-3', detail: 'last nightly run failed (run-red-3)', atMs: NOW - 5 * 60000 }),
        receipt: { schema: 2, runId: 'run-red-3', verdict: 'FAIL', startedAtMs: finishedAtMs - 60000, finishedAtMs, failures },
        deferred: { sinceMs, load1: 31, ncpu: 16 },
      }),
    }));
    assert.ok(line.includes('⏳ Nightly gate deferred — host busy (load 31.0 on 16 CPUs)'), line);
    assert.ok(line.includes('runs by 07:30 regardless'), line);
    assert.ok(line.includes('last: 🔴 **Nightly gate FAILED** — run run-red-3'), line);
    assert.ok(line.includes(`finished ${localTime(finishedAtMs)}`), line);
    assert.ok(line.includes('Failing: suite 1 failed, suite 2 failed'), line);
  });

  test('a malformed deferral record from a foreign loader still renders the status line', () => {
    for (const deferred of [{ sinceMs: 1.5, load1: 1, ncpu: 16 }, { sinceMs: NOW - 60000, load1: 'busy', ncpu: 16 }, {}]) {
      const line = assertOneStatusLine(build({ loadNightly: nightly({ health: healthOf('ok'), deferred }) }));
      assert.equal(line, '✅ Nightly gate OK — ok detail');
    }
  });

  test('silence outranks the deferral (a deferral never hides a dead scheduler)', () => {
    const sinceMs = NOW - 3 * HOUR;
    const line = assertOneStatusLine(build({
      loadNightly: nightly({
        health: healthOf('stale', { atMs: sinceMs, detail: 'no nightly receipt yet' }),
        deferred: { sinceMs, load1: 31.4, ncpu: 16 },
      }),
    }));
    assert.equal(line, '⚠️ **Nightly scheduler is silent** — no tick for over 2 h (or never). Reinstall: `bash tools/install-nightly-schedule.sh`; last state: stale');
  });

  test('a run in flight past the doubled ceiling is silent again', () => {
    const startedAtMs = NOW - 9 * HOUR;
    const line = assertOneStatusLine(build({
      loadNightly: nightly({ health: { ...healthOf('red', { atMs: startedAtMs }), running: { startedAtMs } } }),
    }));
    assert.equal(line, '⚠️ **Nightly scheduler is silent** — no tick for over 2 h (or never). Reinstall: `bash tools/install-nightly-schedule.sh`; last state: red');
  });

  test('stuck and stale states carry the scheduler detail', () => {
    assert.equal(
      assertOneStatusLine(build({ loadNightly: nightly({ health: healthOf('stuck', { detail: '3 attempts this window without a terminal verdict' }) }) })),
      '🟠 **Nightly gate stuck** — 3 attempts this window without a terminal verdict',
    );
    assert.equal(
      assertOneStatusLine(build({ loadNightly: nightly({ health: healthOf('stale', { detail: 'last nightly receipt is 40h old' }) }) })),
      '🟡 **Nightly gate stale** — last nightly receipt is 40h old',
    );
  });

  test('a red gate prints the run, the finish time, and the first 8 failures', () => {
    const finishedAtMs = NOW - 2 * HOUR;
    const failures = Array.from({ length: 10 }, (_, index) => `suite ${index} failed`);
    const line = assertOneStatusLine(build({
      loadNightly: nightly({
        health: healthOf('red', { runId: 'run-red-1', detail: 'last nightly run failed (run-red-1)', atMs: NOW - 5 * 60000 }),
        receipt: { schema: 2, runId: 'run-red-1', verdict: 'FAIL', startedAtMs: finishedAtMs - 60000, finishedAtMs, failures },
      }),
    }));
    assert.equal(line, `🔴 **Nightly gate FAILED** — run run-red-1, finished ${localTime(finishedAtMs)}. Failing: ${failures.slice(0, 8).join(', ')}…. Details: \`node tools/nightly-receipt-status.js\``);
    assert.ok(!line.includes('suite 8'), 'the ninth failure is elided');
  });

  test('a red gate with no receipt failures still renders the line', () => {
    const finishedAtMs = NOW - 30 * 60000;
    const line = assertOneStatusLine(build({
      loadNightly: nightly({
        health: healthOf('red', { runId: 'run-red-2', atMs: NOW - 5 * 60000 }),
        receipt: null,
      }),
    }));
    assert.ok(line.includes('run run-red-2'));
    assert.ok(line.includes('Failing: none reported'));
    assert.ok(line.includes('Details: `node tools/nightly-receipt-status.js`'));
  });

  test('a loader failure that is not MODULE_NOT_FOUND degrades to one unavailable line', () => {
    const boom = () => { throw new Error('nightly store exploded'); };
    assert.equal(build({ loadNightly: boom }), `${HEADING}⚠️ Nightly gate status unavailable: nightly store exploded\n`);
  });

  test('run.js pushes the nightly section between Questions and Training Progress', () => {
    const source = fs.readFileSync(RUN_JS, 'utf8');
    assert.match(source, /require\('\.\/nightly-section'\)/);
    const push = source.indexOf('sections.push(nightlySection)');
    assert.ok(push > 0, 'run.js pushes the nightly section');
    assert.ok(source.indexOf('Pending Questions') < push, 'after Pending Questions');
    assert.ok(push < source.indexOf('buildTrainingSection(brain)'), 'before Training Progress');
    assert.match(source, /6\. Nightly gate health/);
  });

  test('the section module never requires anything outside bin/nightly-*', () => {
    const source = fs.readFileSync(SECTION_JS, 'utf8');
    const requires = [...source.matchAll(/require\(([^\n]*)\)/g)].map(match => match[1]);
    // The two nightly modules arrive through the shared corePath helper (the section is routed
    // personal, the nightly family oss, and the layout rule forbids a personal file a static relative
    // reach into an oss one). So the module names them by COMPONENT -- corePath('tools', ...) -- instead
    // of by a path into the checkout, and the helper itself is the one import it adds.
    assert.deepEqual(requires, [
      "'../../../../tooling/core-path/index.js'",
      "'node:path'",
      "corePath('tools', 'nightly-receipt.js')",
      "corePath('tools', 'nightly-schedule.js')",
    ]);
    assert.doesNotMatch(source, /require\([^\n]*(brain|memda)/);
  });
}

// --- The nightly yields to the landing queue, is BOUNDED, and reads its
// depth through the layout table. The four cases that stood here moved whole to
// tests/helpers/nightly-schedule-landing.js and are registered here, in their ORIGINAL position,
// with this file's own fixtures and seams injected -- titles, order, fixture tree and assertions
// unchanged.
registerLandingScheduleTests({ schedule, fixture, at, readJson, IDLE_HOST, BOUNDED });

// `tick --dry-run`: decide due/not-due and print the command a real tick WOULD run, without running
// it and without writing anything a real tick keeps (no attempts row, no health.json, no lock).
test('CLI: `tick --dry-run` prints the command it would run on an idle host and writes nothing', (t) => {
  const world = fixture(t, { copyBin: true });
  const stubGate = path.join(world.root, BIN_DIR_NAME, 'nightly-gate.sh');
  const gateRan = path.join(world.root, 'dry-run-gate-ran');
  fs.writeFileSync(stubGate, `#!/bin/bash\nprintf 'ran\\n' > '${gateRan}'\nexit 0\n`);
  fs.chmodSync(stubGate, 0o755);
  // The real CLI reads the real host load, and a busy host defers the night; pin it idle in the
  // child by patching node:os before the CLI loads (same scaffolding as above).
  const idleHost = path.join(world.worldRoot, 'idle-host-dry-run.js');
  fs.writeFileSync(idleHost, "require('node:os').loadavg = () => [0, 0, 0];\n");
  const result = spawnSync(process.execPath, ['--require', idleHost, path.join(world.root, BIN_DIR_NAME, 'nightly-schedule.js'), 'tick', '--dry-run'], {
    cwd: world.root, encoding: 'utf8', env: sanitizedGitEnv({ ...process.env, HOME: world.home }),
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.action, 'run');
  assert.equal(parsed.reason, 'due');
  assert.equal(parsed.gatePath, stubGate, 'the reported gate is the bin-dir sibling of the CLI');
  assert.equal(parsed.gateExists, true);
  const expectedArgs = process.platform === 'linux' ? [stubGate] : ['-i', 'bash', stubGate];
  assert.deepEqual(parsed.args, expectedArgs, 'dry-run preserves the platform gate invocation');
  assert.equal(parsed.command, process.platform === 'linux' ? 'bash' : 'caffeinate');
  assert.ok(parsed.commandLine.endsWith(stubGate), parsed.commandLine);
  assert.equal(fs.existsSync(gateRan), false, 'the gate is never spawned');
  assert.equal(fs.existsSync(path.join(world.paths.root, schedule.ATTEMPTS_FILE)), false, 'no attempt row');
  assert.equal(fs.existsSync(path.join(world.paths.root, schedule.HEALTH_FILE)), false, 'no health.json write');
  assert.equal(fs.existsSync(path.join(world.paths.root, schedule.LOCK_DIRECTORY)), false, 'no lock taken');
});
}
