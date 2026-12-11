'use strict';

// The disk reaper's CTM-side job — lib/disk-reaper/job.js —
// driven with a FAKE spawnStreaming, clock, statfs, stat and dispatcher, so nothing here binds a port,
// spawns a real process or reads the real $HOME. The three route handlers are invoked
// directly, the same way tests/disk-reaper-ownership.test.js drives apiOwnership.
//
// What is pinned here:
//   * the `isDue` table (hour gate, 20 h/36 h boundaries, flag off, role gate incl. CTM_DISK_REAPER_REPOS);
//   * the spawn wrapper (`nice -n 19`, `ionice -c3` on Linux) and the kill at deadline + 60 s;
//   * a failed/unparsable child recorded in status(), never thrown;
//   * the alarm: min() threshold, no alarm at/above threshold, stateKey dedupe, toast + darwin notice;
//   * the three routes' shapes, including the 503 for a not-yet-wired job;
//   * the auth rows this job relies on (loopback-only writes).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDiskReaperJob, diskReaperCliPath } = require('../lib/disk-reaper/job');
// The alarm preview names the machine
// through the ONE policy, so these cases assert the policy's own word and never a raw instance id.
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');
// The fixture root `/repo` has no bin dir, so the job falls back to its own join, which the OSS
// export spells with its renamed bin dir; derive the expectation from the module, never a literal.
const FIXTURE_CLI = diskReaperCliPath('/repo');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');
const reaper = require('../lib/api/disk-reaper');
// Defect A: the same resolver the boot site uses (server/parts/60-run-boot.js), so the test
// proves the repo root the job is armed with actually holds the CLI.
const { resolveRepoRoot } = require('@memda/shared/repo-root');
// Defect B: the real request-zone guard, so the test runs the route INSIDE a zone exactly as
// the HTTP server does.
const mainDbCensus = require('../lib/main-db-census');

const HOUR_MS = 60 * 60 * 1000;

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Fixtures: temp state dirs, fake clock/fs/seams.
// ──────────────────────────────────────────────────────────────────────────────────────────────

const _tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  _tmpDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of _tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** One `run_end` ledger line, as tools/disk-reaper/lib/run.js writes it. */
function runEndLine(tsMs, stopped = null) {
  return {
    v: 1,
    ts: new Date(tsMs).toISOString(),
    run: 'run-1',
    machine: 'box',
    type: 'run_end',
    stopped,
    totals: { removedCount: 2, removedBytes: 4096, reportedCount: 1 },
    df: { before: 10, after: 20 },
  };
}

function writeLedger(dir, lines) {
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
}

/** A lib/process-launch `spawnStreaming` handle: `{ pid, kill(signal), done }` (`done` is a promise). */
function fakeHandle({ pid = 4242 } = {}) {
  const kills = [];
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  return { pid, kills, kill(signal = 'SIGTERM') { kills.push(signal); }, done, resolveDone };
}

/**
 * A `spawnStreaming` double: records every call, streams stdout/stderr through `onChunk` then resolves
 * `done` on the next tick — mirroring lib/process-launch.js's `{ pid, kill, done }` contract (never a
 * Node ChildProcess; never a rejection).
 */
function fakeSpawnStreaming({ stdout = '', stderr = '', code = 0, signal = null, spawnError = null, pid = 4242 } = {}) {
  const spawnStreaming = (command, argv, options) => {
    const handle = fakeHandle({ pid });
    spawnStreaming.calls.push({ command, argv, options, handle });
    process.nextTick(() => {
      if (spawnError) { handle.resolveDone({ code: null, signal: null, error: spawnError }); return; }
      if (stdout) options.onChunk('stdout', stdout);
      if (stderr) options.onChunk('stderr', stderr);
      handle.resolveDone({ code, signal, error: null });
    });
    return handle;
  };
  spawnStreaming.calls = [];
  return spawnStreaming;
}

/** A setTimeout double: never fires; the test invokes `fire()` deliberately. */
function fakeTimers() {
  const pending = [];
  return {
    pending,
    setTimeout(fn, ms) { const timer = { fn, ms, cleared: false }; pending.push(timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
  };
}

function makeJob(overrides = {}) {
  const dir = overrides.dir || mkTmp('ctm-disk-job-');
  const env = { HOME: '/fixtures/home', PATH: '', ...(overrides.env || {}) };
  const job = createDiskReaperJob({
    repoRoot: '/repo',
    port: 3456,
    machineId: 'inst-test',
    stateDir: dir,
    env,
    now: overrides.now || (() => Date.now()),
    statfs: overrides.statfs || (async () => ({ bsize: 4096, blocks: 1000, bavail: 250 })),
    stat: overrides.stat || (async () => ({ dev: 1 })),
    access: overrides.access || (async () => { throw new Error('enoent'); }),
    platform: overrides.platform || 'darwin',
    resolveRole: overrides.resolveRole || (() => ({ role: 'primary' })),
    dispatcher: overrides.dispatcher,
    broadcastToAll: overrides.broadcastToAll,
    notifyDesktop: overrides.notifyDesktop,
    spawnStreaming: overrides.spawnStreaming,
    setTimeout: overrides.setTimeout,
    clearTimeout: overrides.clearTimeout,
    deadlineMs: overrides.deadlineMs,
    // Defect A: `/repo` has no CLI, so the default pretend-it-exists probe keeps the
    // spawn tests on the happy path; the cli-missing test injects `false` explicitly.
    fileExists: overrides.fileExists || (async () => true),
    // Defect B: production default is lib/main-db-census.js#runOutsideRequestZone; the
    // negative test injects a passthrough to prove the escape is load-bearing.
    runOutsideRequestZone: overrides.runOutsideRequestZone,
  });
  return { dir, job };
}

/** Noon-ish local timestamp at a chosen local HOUR on a fixed day. */
function atLocalHour(hour, minute = 30) {
  return new Date(2026, 11, 3, hour, minute, 0, 0).getTime(); // 2026-12-03
}

// ──────────────────────────────────────────────────────────────────────────────────────────────
// The isDue table.
// ──────────────────────────────────────────────────────────────────────────────────────────────

test('no ledger -> due (the 36 h clause fires from a cold start)', async () => {
  const { job } = makeJob({ now: () => atLocalHour(4) });
  assert.equal(await job.isDue(), true);
});

test('a successful run_end 21 h ago is due only at/after CTM_DISK_REAPER_HOUR', async () => {
  const now = atLocalHour(4);
  const dir = mkTmp('ctm-disk-job-');
  writeLedger(dir, [runEndLine(now - 21 * HOUR_MS)]);

  const before = makeJob({ dir, now: () => atLocalHour(4), env: { CTM_DISK_REAPER_HOUR: '5' } });
  assert.equal(await before.job.isDue(), false, '04:30 is before the 05:00 gate');

  const after = makeJob({ dir, now: () => atLocalHour(6), env: { CTM_DISK_REAPER_HOUR: '5' } });
  assert.equal(await after.job.isDue(), true, '06:30 is after the 05:00 gate');
});

test('the 20 h and 36 h boundaries are strict (`>`), not inclusive', async () => {
  const now = atLocalHour(9); // well past any hour gate

  const at20 = mkTmp('ctm-disk-job-');
  writeLedger(at20, [runEndLine(now - 20 * HOUR_MS)]);
  assert.equal(await makeJob({ dir: at20, now: () => now }).job.isDue(), false, 'exactly 20 h is still "within 20 h"');

  const past20 = mkTmp('ctm-disk-job-');
  writeLedger(past20, [runEndLine(now - 20 * HOUR_MS - 1000)]);
  assert.equal(await makeJob({ dir: past20, now: () => now }).job.isDue(), true, '20 h + 1 s and hour >= gate');

  // The 36 h clause is hour-independent, so its boundary is measured at the low-hour instant itself.
  const low = atLocalHour(2);

  const at36 = mkTmp('ctm-disk-job-');
  writeLedger(at36, [runEndLine(low - 36 * HOUR_MS)]);
  assert.equal(await makeJob({ dir: at36, now: () => low }).job.isDue(), false, 'exactly 36 h, hour below gate');

  const past36 = mkTmp('ctm-disk-job-');
  writeLedger(past36, [runEndLine(low - 36 * HOUR_MS - 1000)]);
  assert.equal(await makeJob({ dir: past36, now: () => low }).job.isDue(), true, '36 h + 1 s, any hour');
});

test('a holders-unavailable run_end does NOT count as a successful run', async () => {
  const now = atLocalHour(9);
  const dir = mkTmp('ctm-disk-job-');
  writeLedger(dir, [runEndLine(now - 1 * HOUR_MS, 'holders-unavailable')]);
  assert.equal(await makeJob({ dir, now: () => now }).job.isDue(), true,
    'a holder-unavailable run is not a success, so the run is due again');
});

test('CTM_DISK_REAPER=0 disables the run whatever the role or ledger', async () => {
  const now = atLocalHour(9);
  const dir = mkTmp('ctm-disk-job-');
  writeLedger(dir, [runEndLine(now - 40 * HOUR_MS)]);
  const { job } = makeJob({ dir, now: () => now, env: { CTM_DISK_REAPER: '0' } });
  assert.equal(await job.isDue(), false);
  assert.equal((await job.status()).enabled, false);
});

test('the role gate — primary+installed armed; dev/test only with CTM_DISK_REAPER_REPOS; unknown off', async () => {
  const now = atLocalHour(9);
  const off = makeJob({ now: () => now, resolveRole: () => ({ role: 'dev' }) });
  assert.equal(await off.job.isDue(), false, 'dev role, no REPOS -> off');

  const on = makeJob({
    now: () => now,
    resolveRole: () => ({ role: 'dev' }),
    env: { CTM_DISK_REAPER_REPOS: '/fixtures/a, /fixtures/b' },
  });
  assert.equal(await on.job.isDue(), true, 'dev role WITH REPOS -> armed');

  const testRole = makeJob({ now: () => now, resolveRole: () => ({ role: 'test' }) });
  assert.equal(await testRole.job.isDue(), false, 'test role, no REPOS -> off');

  const installed = makeJob({ now: () => now, resolveRole: () => ({ role: 'installed' }) });
  assert.equal(await installed.job.isDue(), true, 'installed is a real user machine -> armed');
  assert.equal((await installed.job.status()).enabled, true, 'installed reports enabled');

  const unknown = makeJob({ now: () => now, resolveRole: () => ({ role: 'unknown' }) });
  assert.equal(await unknown.job.isDue(), false, 'unknown role -> never due (fail closed)');
  assert.equal((await unknown.job.status()).enabled, false, 'unknown reports disabled');

  const primary = makeJob({ now: () => now, resolveRole: () => ({ role: 'primary' }) });
  assert.equal(await primary.job.isDue(), true, 'primary is always armed');
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// The spawn wrapper and the kill.
// ──────────────────────────────────────────────────────────────────────────────────────────────

test('the child is wrapped `nice -n 19` (darwin: no ionice) and carries the doc args', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ runId: 'x', stopped: null, totals: {} }) });
  const { job } = makeJob({ spawnStreaming, platform: 'darwin' });
  const record = await job.runReaper();
  assert.equal(spawnStreaming.calls.length, 1);
  const { command, argv, options } = spawnStreaming.calls[0];
  assert.equal(command, 'nice');
  assert.deepEqual(argv.slice(0, 3), ['-n', '19', process.execPath]);
  assert.deepEqual(argv.slice(3), [
    FIXTURE_CLI, '--apply', '--json', '--ctm-url', 'http://127.0.0.1:3456', '--idle-hours', '72',
  ]);
  // The launch rides lib/process-launch#spawnStreaming (not a bare child_process.spawn): NO node-only
  // `detached`/`stdio` options are passed (they are UNSUPPORTED_OPTIONS there and would force native).
  assert.deepEqual(Object.keys(options).sort(), ['env', 'killSignal', 'onChunk', 'timeoutMs']);
  assert.equal(options.killSignal, 'SIGKILL');
  assert.equal(options.timeoutMs, 0, 'the escalation is the job timer, not spawnStreaming\'s');
  assert.equal(record.ok, true);
  assert.equal(record.exitCode, 0);
});

test('on Linux with ionice present the wrapper is `ionice -c3 nice -n 19`', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) });
  const access = async (p) => {
    if (p === '/usr/bin/ionice') return;
    throw new Error('enoent');
  };
  const { job } = makeJob({ spawnStreaming, platform: 'linux', access, env: { PATH: '/usr/bin:/bin' } });
  await job.runReaper();
  assert.equal(spawnStreaming.calls[0].command, 'ionice');
  assert.deepEqual(spawnStreaming.calls[0].argv.slice(0, 4), ['-c3', 'nice', '-n', '19']);
});

test('on Linux WITHOUT ionice the wrapper is plain `nice -n 19`', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) });
  const { job } = makeJob({ spawnStreaming, platform: 'linux', env: { PATH: '/usr/bin' } }); // access throws by default
  await job.runReaper();
  assert.equal(spawnStreaming.calls[0].command, 'nice');
});

test('a dry run omits --apply, and CTM_DISK_REAPER_REPOS adds one --repo per entry', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) });
  const { job } = makeJob({
    spawnStreaming,
    env: { CTM_DISK_REAPER_REPOS: '/fixtures/a,/fixtures/b', CTM_DISK_REAPER_IDLE_HOURS: '12' },
  });
  await job.runReaper({ dry: true });
  const argv = spawnStreaming.calls[0].argv;
  assert.ok(!argv.includes('--apply'), 'dry run never passes --apply');
  assert.deepEqual(argv.slice(-4), ['--repo', '/fixtures/a', '--repo', '/fixtures/b']);
  assert.equal(argv[argv.indexOf('--idle-hours') + 1], '12');
});

test('the group is SIGKILLed through the handle at deadline + 60 s', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) });
  const timers = fakeTimers();
  const { job } = makeJob({
    spawnStreaming, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, deadlineMs: 1000,
  });
  const record = await job.runReaper();
  const handle = spawnStreaming.calls[0].handle;
  assert.equal(timers.pending.length, 1);
  assert.equal(timers.pending[0].ms, 1000 + 60_000, 'the kill timer is deadline + 60 s');
  assert.equal(timers.pending[0].cleared, true, 'the timer is cleared when the child closes first');
  // Fire it as if the deadline elapsed: the whole detached process group is SIGKILLed via the handle.
  timers.pending[0].fn();
  assert.deepEqual(handle.kills, ['SIGKILL']);
  assert.equal(record.killed, true);
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// A failure is RECORDED, never thrown.
// ──────────────────────────────────────────────────────────────────────────────────────────────

test('a non-zero exit is recorded (ok:false), not thrown', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ runId: 'r', stopped: null, totals: {} }), code: 2 });
  const { job } = makeJob({ spawnStreaming });
  const record = await job.runReaper();
  assert.equal(record.ok, false);
  assert.equal(record.exitCode, 2);
  const status = await job.status();
  assert.equal(status.lastRun.ok, false);
  assert.equal(status.lastRun.exitCode, 2);
});

test('unparsable stdout is recorded as `unparsable-json`, not thrown', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: 'not json at all' });
  const { job } = makeJob({ spawnStreaming });
  const record = await job.runReaper();
  assert.equal(record.ok, false);
  assert.equal(record.error, 'unparsable-json');
  assert.equal((await job.status()).lastRun.error, 'unparsable-json');
});

test('a launch failure (done resolves with `error`) is recorded, not thrown', async () => {
  const spawnStreaming = fakeSpawnStreaming({ spawnError: new Error('EACCES') });
  const { job } = makeJob({ spawnStreaming });
  const record = await job.runReaper();
  assert.equal(record.ok, false);
  assert.match(String(record.error), /spawn-error: EACCES/);
});

test('a synchronous spawnStreaming throw is recorded, never rethrown', async () => {
  const spawnStreaming = () => { throw new Error('broker exploded'); };
  spawnStreaming.calls = [];
  const { job } = makeJob({ spawnStreaming });
  const record = await job.runReaper();
  assert.equal(record.ok, false);
  assert.match(String(record.error), /spawn-failed: broker exploded/);
  assert.equal((await job.status()).lastRun.ok, false);
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Defect A — the CLI path: the job must be armed with a root that really holds the CLI, and a
// missing CLI must be a recorded `cli-missing:<path>`, never the misleading `unparsable-json`.
// ──────────────────────────────────────────────────────────────────────────────────────────────

test('A: the boot-armed repoRoot (resolveRepoRoot of the CTM dir) resolves to a directory holding the CLI', () => {
  // Exactly what server/parts/60-run-boot.js does now: resolve the tools root from the
  // CTM directory. Before the fix it passed S.__dirname itself, so job.js built
  // <ctm>/bin/disk-reaper.js (MODULE_NOT_FOUND -> unparsable-json).
  const ctmDir = path.resolve(__dirname, '..');
  const root = resolveRepoRoot(ctmDir);
  assert.notEqual(root, ctmDir, 'the resolved root is the tools repo root, not the CTM directory');
  const cli = diskReaperCliPath(root);
  assert.equal(fs.existsSync(cli), true, `the CLI exists at ${cli}`);
  assert.equal(fs.statSync(cli).isFile(), true, 'the CLI path is a file');

  // The boot site really passes the resolvable root, not the raw dir.
  const bootSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '60-run-boot.js'), 'utf8');
  assert.match(bootSrc, /repoRoot:\s*S\.resolveRepoRoot\(S\.__dirname\)/, '60-run-boot.js resolves the tools root');
});

test('A: a missing CLI file is a recorded `cli-missing:<path>` run, never a spawn or unparsable-json', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) });
  const { job } = makeJob({ spawnStreaming, fileExists: async () => false });
  const record = await job.runReaper();
  assert.equal(record.ok, false);
  assert.equal(record.error, `cli-missing:${FIXTURE_CLI}`);
  assert.equal(spawnStreaming.calls.length, 0, 'nothing is spawned when the CLI is absent');
  const status = await job.status();
  assert.equal(status.lastRun.ok, false);
  assert.equal(status.lastRun.error, `cli-missing:${FIXTURE_CLI}`);
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Defect D — a dev/test run is confined to `--only worktrees`; primary/installed keep the full run.
// ──────────────────────────────────────────────────────────────────────────────────────────────

test('D: a dev/test role passes `--only worktrees`; primary/installed run every phase', async () => {
  for (const role of ['primary', 'installed']) {
    const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) });
    const { job } = makeJob({ spawnStreaming, resolveRole: () => ({ role }) });
    await job.runReaper();
    assert.ok(!spawnStreaming.calls[0].argv.includes('--only'), `${role} runs the full phase set`);
  }

  for (const role of ['dev', 'test', 'unknown']) {
    const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) });
    const { job } = makeJob({
      spawnStreaming,
      resolveRole: () => ({ role }),
      env: { CTM_DISK_REAPER_REPOS: '/fixtures/a' },
    });
    await job.runReaper();
    const { argv } = spawnStreaming.calls[0];
    const idx = argv.indexOf('--only');
    assert.ok(idx !== -1, `${role} passes --only`);
    assert.equal(argv[idx + 1], 'worktrees', `${role} is confined to the worktrees phase`);
  }
});

test('the descriptor run() never rejects even when the alarm dispatch throws', async () => {
  const dispatcher = { dispatch: async () => { throw new Error('push down'); } };
  const statfs = async () => ({ bsize: 4096, blocks: 1000, bavail: 1 }); // very low -> alarm fires
  const { job } = makeJob({ dispatcher, statfs, env: { CTM_DISK_ALARM_FREE_BYTES: '999999999999' } });
  await job.descriptor.run(); // must resolve, never reject
  assert.equal(job.descriptor.name, 'disk-reaper');
  assert.equal(job.descriptor.intervalMs, 3_600_000);
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// The alarm.
// ──────────────────────────────────────────────────────────────────────────────────────────────

/** A dispatcher double that dedupes by stateKey (what pushStore.claimNotification does). */
function dedupeDispatcher() {
  const seen = new Set();
  const calls = [];
  return {
    calls,
    dispatchedCount: () => seen.size,
    async dispatch(input) {
      calls.push(input);
      if (seen.has(input.stateKey)) return { ok: true, skipped: 'dedupe' };
      seen.add(input.stateKey);
      return { ok: true, skipped: null };
    },
  };
}

test('the threshold is min(bytes, pct% of total) — whichever is lower wins', async () => {
  // total = 1000 * 4096 = 4_096_000 bytes. pct 50% = 2_048_000; bytes floor 1_000_000 -> min = 1_000_000.
  const bytesFloorWins = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 100 }),
    env: { CTM_DISK_ALARM_FREE_BYTES: '1000000', CTM_DISK_ALARM_FREE_PCT: '50' },
  });
  const a = await bytesFloorWins.job.checkAlarm();
  assert.equal(a.mounts[0].thresholdBytes, 1_000_000, 'the byte floor is the lower of the two');

  // pct 10% = 409_600; bytes floor 999_999_999 -> min = 409_600.
  const pctFloorWins = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 100 }),
    env: { CTM_DISK_ALARM_FREE_BYTES: '999999999', CTM_DISK_ALARM_FREE_PCT: '10' },
  });
  const b = await pctFloorWins.job.checkAlarm();
  assert.equal(b.mounts[0].thresholdBytes, 409_600, 'the pct floor is the lower of the two');
});

test('free space = bavail * bsize, and no alarm fires at or above the threshold', async () => {
  // free = 250 * 4096 = 1_024_000; threshold (pct 25% of 4_096_000) = 1_024_000 -> free == threshold, no alarm.
  const dispatcher = dedupeDispatcher();
  const broadcasts = [];
  const { job } = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 250 }),
    dispatcher,
    broadcastToAll: (m) => broadcasts.push(m),
    env: { CTM_DISK_ALARM_FREE_BYTES: '999999999', CTM_DISK_ALARM_FREE_PCT: '25' },
  });
  const alarm = await job.checkAlarm();
  assert.equal(alarm.mounts[0].freeBytes, 1_024_000);
  assert.equal(alarm.mounts[0].low, false, 'free >= threshold is not low');
  assert.equal(dispatcher.calls.length, 0);
  assert.equal(broadcasts.length, 0);
});

test('below the threshold dispatches disk_low + a toast, with the doc stateKey and preview', async () => {
  const dispatcher = dedupeDispatcher();
  const broadcasts = [];
  const desktops = [];
  const { job } = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 10 }), // free = 40960
    dispatcher,
    broadcastToAll: (m) => broadcasts.push(m),
    notifyDesktop: (title, body) => desktops.push({ title, body }),
    platform: 'darwin',
    env: { CTM_DISK_ALARM_FREE_BYTES: '999999999', CTM_DISK_ALARM_FREE_PCT: '25' }, // threshold 1_024_000
    now: () => atLocalHour(9),
  });
  const alarm = await job.checkAlarm();
  assert.equal(alarm.alarms.length, 1);

  const push = dispatcher.calls[0];
  assert.equal(push.category, 'disk_low');
  assert.equal(push.source, 'disk-reaper');
  assert.equal(push.severity, 'high');
  assert.equal(push.stateKey, 'disk_low:inst-test:/fixtures/home:2026-12-03');
  // The preview names the machine through the policy ("this machine" — the job is armed with
  // its OWN id); the raw id rides only the machine-readable `stateKey` above.
  assert.equal(push.privatePreview, 'this machine: 0 GB free on /fixtures/home (alarm below 0 GB)');
  // `looksLikeMachineId` is asserted on the LABEL, not the sentence: the sentence carries a mount path,
  // and the predicate treats any '/' as id-shaped.
  const machineLabel = push.privatePreview.slice(0, push.privatePreview.indexOf(':'));
  assert.equal(machineLabel, 'this machine');
  assert.equal(looksLikeMachineId(machineLabel), false, 'the machine label is never an id');
  assert.equal(machineLabel.includes('inst-test'), false, 'the id stays in stateKey alone');

  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].type, 'toast');
  assert.equal(broadcasts[0].level, 'error');
  assert.equal(broadcasts[0].message, push.privatePreview);

  assert.equal(desktops.length, 1, 'darwin gets a desktop notice');
});

test('the stateKey dedupes to one alarm per mount per day across repeated checks', async () => {
  const dispatcher = dedupeDispatcher();
  const { job } = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 1 }),
    dispatcher,
    env: { CTM_DISK_ALARM_FREE_BYTES: '999999999' },
    now: () => atLocalHour(9),
  });
  await job.checkAlarm();
  await job.checkAlarm();
  await job.checkAlarm();
  assert.equal(dispatcher.calls.length, 3, 'each check attempts a push');
  assert.equal(dispatcher.dispatchedCount(), 1, 'the dispatcher claims the stateKey once');
});

test('CTM_DISK_ALARM=0 suppresses the push and the toast but still reports the mounts', async () => {
  const dispatcher = dedupeDispatcher();
  const broadcasts = [];
  const { job } = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 1 }),
    dispatcher,
    broadcastToAll: (m) => broadcasts.push(m),
    env: { CTM_DISK_ALARM: '0', CTM_DISK_ALARM_FREE_BYTES: '999999999' },
  });
  const alarm = await job.checkAlarm();
  assert.equal(alarm.mounts.length, 1, 'mounts are still measured');
  assert.equal(alarm.alarms.length, 0);
  assert.equal(dispatcher.calls.length, 0);
  assert.equal(broadcasts.length, 0);
});

test('distinct filesystems are deduped by dev; $HOME and each repo are measured', async () => {
  const devices = { '/fixtures/home': 7, '/fixtures/a': 7, '/fixtures/b': 8 };
  const { job } = makeJob({
    stat: async (p) => {
      if (!(p in devices)) throw new Error('enoent');
      return { dev: devices[p] };
    },
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 250 }),
    env: { CTM_DISK_REAPER_REPOS: '/fixtures/a,/fixtures/b' },
  });
  const alarm = await job.checkAlarm();
  assert.equal(alarm.mounts.length, 2, 'dev 7 appears once (HOME == /fixtures/a filesystem), dev 8 once');
  assert.deepEqual(alarm.mounts.map((m) => m.mount), ['/fixtures/home', '/fixtures/b']);
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// status() shape.
// ──────────────────────────────────────────────────────────────────────────────────────────────

test('status(): enabled/lastRun/nextDueAt/mounts, and lastRun reads the ledger run_end', async () => {
  const now = atLocalHour(9);
  const dir = mkTmp('ctm-disk-job-');
  writeLedger(dir, [runEndLine(now - 30 * HOUR_MS, 'max-removals')]);
  const { job } = makeJob({ dir, now: () => now, statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 250 }) });
  const status = await job.status();
  assert.equal(status.enabled, true);
  assert.equal(status.lastRun.ok, true);
  assert.equal(status.lastRun.stopped, 'max-removals');
  assert.equal(status.lastRun.endedAt, new Date(now - 30 * HOUR_MS).toISOString());
  assert.ok(status.nextDueAt === null || typeof status.nextDueAt === 'string');
  assert.equal(status.alarm.mounts.length, 1);
  assert.deepEqual(Object.keys(status.alarm.mounts[0]).sort(),
    ['dev', 'freeBytes', 'low', 'mount', 'thresholdBytes', 'totalBytes'].sort());
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Routes.
// ──────────────────────────────────────────────────────────────────────────────────────────────

function fakeRes() {
  return {
    status: null,
    headers: null,
    body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(text) { this.body = JSON.parse(String(text)); },
  };
}

test('route: GET /api/disk-reaper/status serves job.status()', async () => {
  const { job } = makeJob({ now: () => atLocalHour(9) });
  reaper.configure({ job });
  const res = fakeRes();
  await reaper.apiStatus({ method: 'GET', url: '/api/disk-reaper/status' }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.enabled, true);
  assert.ok(res.body.alarm && Array.isArray(res.body.alarm.mounts));
});

test('route: POST /api/disk-reaper/run?dry=1 runs dry and returns the RunResult', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ runId: 'r1', mode: 'dry', stopped: null, totals: { removedCount: 0 } }) });
  const { job } = makeJob({ spawnStreaming });
  reaper.configure({ job });
  const res = fakeRes();
  await reaper.apiRun({ method: 'POST', url: '/api/disk-reaper/run?dry=1' }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.dry, true);
  assert.equal(res.body.run.runId, 'r1');
  assert.ok(!spawnStreaming.calls[0].argv.includes('--apply'), 'dry run omitted --apply');
});

test('route: POST /api/disk-reaper/run (no dry) runs the apply form', async () => {
  const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ runId: 'r2', mode: 'apply', stopped: null, totals: {} }) });
  const { job } = makeJob({ spawnStreaming });
  reaper.configure({ job });
  const res = fakeRes();
  await reaper.apiRun({ method: 'POST', url: '/api/disk-reaper/run' }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.dry, false);
  assert.ok(spawnStreaming.calls[0].argv.includes('--apply'));
});

test('route: POST /api/disk-reaper/alarm-check runs checkAlarm() and returns the alarm block', async () => {
  const dispatcher = dedupeDispatcher();
  const { job } = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 1 }),
    dispatcher,
    env: { CTM_DISK_ALARM_FREE_BYTES: '999999999' },
  });
  reaper.configure({ job });
  const res = fakeRes();
  await reaper.apiAlarmCheck({ method: 'POST', url: '/api/disk-reaper/alarm-check' }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.alarms.length, 1);
  assert.equal(dispatcher.calls.length, 1);
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Defect B — the alarm dispatch must run OUTSIDE the HTTP request zone (lib/main-db-census.js).
// The mobile dispatcher writes the main DB; a route may not do that in its own zone
// (REQUEST_MODE 'throw' -> CTM_MAIN_DB_REQUEST_FORBIDDEN, exactly the dev-proof failure).
// ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A fake main-DB handle wrapped by the census tripwire, plus a dispatcher that runs a statement
 * through it. Any statement run INSIDE a request zone throws CTM_MAIN_DB_REQUEST_FORBIDDEN.
 */
function guardedDispatcher() {
  // Arm the tripwire for the wrap; `_shouldArm` reads this at call time, so a shell value of '0'
  // would otherwise hand back an unwrapped handle and make every assertion below vacuous.
  const prev = process.env.CTM_MAIN_DB_TRIPWIRE;
  process.env.CTM_MAIN_DB_TRIPWIRE = '1';
  let guarded;
  try {
    const stmt = { source: 'INSERT INTO push_store (state_key) VALUES (?)', run: () => ({ changes: 1 }) };
    const raw = { prepare: () => stmt };
    guarded = mainDbCensus.maybeInstrument(raw);
    assert.notEqual(guarded, raw, 'the census armed and wrapped the handle');
  } finally {
    if (prev === undefined) delete process.env.CTM_MAIN_DB_TRIPWIRE;
    else process.env.CTM_MAIN_DB_TRIPWIRE = prev;
  }
  // The process's census instance must be in throw mode for the negative assertion to mean anything.
  assert.equal(mainDbCensus.getRequestGuard().mode, 'throw', 'the request-zone guard is in throw mode');
  return {
    dispatched: false,
    async dispatch(input) {
      guarded.prepare('INSERT INTO push_store (state_key) VALUES (?)').run(input.stateKey);
      this.dispatched = true;
      return { ok: true };
    },
  };
}

test('B: POST /api/disk-reaper/alarm-check dispatches OUTSIDE the request zone (dispatched:true)', async () => {
  const dispatcher = guardedDispatcher();
  const { job } = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 1 }),
    dispatcher,
    env: { CTM_DISK_ALARM_FREE_BYTES: '999999999' },
  });
  reaper.configure({ job });
  const res = fakeRes();
  // Run the route INSIDE a request zone, exactly as the HTTP server does.
  await mainDbCensus.runInRequestZone(
    { method: 'POST', pathname: '/api/disk-reaper/alarm-check' },
    () => reaper.apiAlarmCheck({ method: 'POST', url: '/api/disk-reaper/alarm-check' }, res),
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.alarms.length, 1);
  assert.equal(res.body.alarms[0].dispatched, true, 'the push dispatched through the zone exit');
  assert.equal(res.body.alarms[0].dispatchError, undefined, 'no forbidden-in-request-zone error');
  assert.equal(dispatcher.dispatched, true);
});

test('B: without the zone exit the same dispatch is refused (proves the escape is load-bearing)', async () => {
  const dispatcher = guardedDispatcher();
  const { job } = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 1 }),
    dispatcher,
    runOutsideRequestZone: (fn) => fn(), // the pre-fix behaviour: dispatch inline, inside the zone
    env: { CTM_DISK_ALARM_FREE_BYTES: '999999999' },
  });
  reaper.configure({ job });
  const res = fakeRes();
  await mainDbCensus.runInRequestZone(
    { method: 'POST', pathname: '/api/disk-reaper/alarm-check' },
    () => reaper.apiAlarmCheck({ method: 'POST', url: '/api/disk-reaper/alarm-check' }, res),
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.alarms[0].dispatched, false);
  assert.match(String(res.body.alarms[0].dispatchError), /forbidden in request zone/);
});

test('B: the hourly Scheduler tick (descriptor.run) dispatches with no request zone at all', async () => {
  const dispatcher = guardedDispatcher();
  const { job } = makeJob({
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 1 }),
    dispatcher,
    spawnStreaming: fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) }),
    env: { CTM_DISK_ALARM_FREE_BYTES: '999999999' },
  });
  // lib/scheduler.js invokes descriptor.run from a setInterval (lib/scheduler.js:135), never inside a
  // request zone: the guarded dispatch must succeed with no zone wrapper.
  await job.descriptor.run();
  assert.equal(dispatcher.dispatched, true, 'the tick dispatched the alarm with no request zone');
});

test('route: before boot wires the job, every reaper route answers 503', async () => {
  reaper.configure({ job: null }); // explicit null clears the seam
  for (const [fn, method, url] of [
    [reaper.apiStatus, 'GET', '/api/disk-reaper/status'],
    [reaper.apiRun, 'POST', '/api/disk-reaper/run'],
    [reaper.apiAlarmCheck, 'POST', '/api/disk-reaper/alarm-check'],
  ]) {
    const res = fakeRes();
    await fn({ method, url }, res);
    assert.equal(res.status, 503, `${url} answers 503 with no job`);
    assert.equal(res.body.error, 'job_unavailable');
  }
});

// ──────────────────────────────────────────────────────────────────────────────────────────────
// Auth rows — the loopback-only writes the lead decided on.
// ──────────────────────────────────────────────────────────────────────────────────────────────

test('auth: status is a read, run/alarm-check are loopback-only admin writes', () => {
  const status = getHttpAuthRule('GET', '/api/disk-reaper/status');
  assert.equal(status.scope, 'read');
  assert.equal(status.mutation, false);
  assert.ok(!status.loopbackOnly, 'status is not loopback-only (an unruled remote read is refused by scope alone)');

  for (const p of ['/api/disk-reaper/run', '/api/disk-reaper/alarm-check']) {
    const rule = getHttpAuthRule('POST', p);
    assert.equal(rule.scope, 'admin');
    assert.equal(rule.mutation, true);
    assert.equal(rule.loopbackOnly, true, `${p} is loopback-only`);
    // An authenticated remote admin is refused before the scope gate.
    assert.deepEqual(
      authorize({ authenticated: true, isLoopback: false, scopes: new Set(['admin']) }, rule),
      { ok: false, status: 403, code: 'loopback_only' });
    // A loopback owner is admitted.
    assert.equal(authorize({ authenticated: true, isLoopback: true, scopes: new Set(['admin']) }, rule).ok, true);
  }
});

test('role: with no injected resolver, a tools/dev.sh instance (CTM_DEV_INSTANCE=1, no DEV_CTM_PORT) is dev and confined to worktrees', async () => {
  // tools/dev.sh exports CTM_DEV_INSTANCE=1 and a scratch CTM_DATA_DIR but keeps DEV_CTM_PORT shell-local, so the
  // shared instance role reads 'unknown'. The job resolves its role like server/init/06.js's self-restart
  // watchdog (selfRestartRoleOf): unknown + CTM_DEV_INSTANCE=1 -> dev. A dev role still needs
  // CTM_DISK_REAPER_REPOS and still runs the worktree phase only.
  const base = { HOME: '/fixtures/home', PATH: '', CTM_DATA_DIR: '/fixtures/dev-data', CTM_DEV_INSTANCE: '1' };
  const make = (env) => {
    const spawnStreaming = fakeSpawnStreaming({ stdout: JSON.stringify({ stopped: null }) });
    const job = createDiskReaperJob({
      repoRoot: '/repo', port: 3456, machineId: 'inst-test', stateDir: mkTmp('ctm-disk-job-'), env,
      statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 250 }),
      stat: async () => ({ dev: 1 }),
      access: async () => { throw new Error('enoent'); },
      fileExists: async () => true,
      platform: 'linux', spawnStreaming,
    });
    return { job, spawnStreaming };
  };
  const unarmed = make(base);
  assert.equal((await unarmed.job.status()).enabled, false, 'a dev role without CTM_DISK_REAPER_REPOS is off');

  const armed = make({ ...base, CTM_DISK_REAPER_REPOS: '/fixtures/a' });
  assert.equal((await armed.job.status()).enabled, true, 'CTM_DEV_INSTANCE=1 resolves to dev, armed by REPOS');
  await armed.job.runReaper();
  const { argv } = armed.spawnStreaming.calls[0];
  assert.equal(argv[argv.indexOf('--only') + 1], 'worktrees', 'dev stays confined to the worktree phase');

  const noMark = make({ HOME: '/fixtures/home', PATH: '', CTM_DATA_DIR: '/fixtures/dev-data', CTM_DISK_REAPER_REPOS: '/fixtures/a' });
  assert.equal((await noMark.job.status()).enabled, false, 'without the dev mark the role stays unknown: off (fail closed)');
});
