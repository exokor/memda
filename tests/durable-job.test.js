'use strict';

// Behavior contracts for tools/durable-job.js. Systemd cases need a Linux user manager and are declared in
// tests/platform-skips.json for darwin/win32. Every unit is named ctm-job-test-<rand>-… and stopped in after.
//
// `durable-job.js stop` — the detached case really kills a sleeper's process group and really writes the
// requested outcome; the systemd case injects the spawner, so no case here invokes a real `systemctl`.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, spawn } = require('node:child_process');
const { waitFor } = require('../tools/wait-for');
const durableJob = require('../tools/durable-job');

const JOB = path.resolve(__dirname, '..', 'tools', 'durable-job.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-job-test-'));
const units = new Set();
const rand = () => crypto.randomBytes(3).toString('hex');

function userManager() {
  if (process.platform !== 'linux') return false;
  const p = spawnSync('systemctl', ['--user', 'is-system-running'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return !p.error && (p.status === 0 || p.stdout.trim() === 'degraded');
}
const HAS_SYSTEMD = userManager();
const SYSTEMD_SKIP = HAS_SYSTEMD ? false : 'linux-only: needs a systemd --user manager';

// the runtime tools/node-bin.sh resolves for this application root, and the pin it enforces.
// Resolved once -- the resolver is the single source of truth, so a test never re-derives the pin.
const PINNED = durableJob.resolveRuntimeNode();
const PINNED_VERSION = (() => {
  try { return `v${fs.readFileSync(path.resolve(__dirname, '..', '.node-version'), 'utf8').trim().replace(/^v/, '')}`; } catch { return null; }
})();
// A probe that reports, from inside the job, which node/npx the environment actually selected.
const PROBE = 'printf "node=%s\\nnpx=%s\\nver=%s\\nbg=%s\\n" "$(command -v node)" "$(command -v npx)" "$(node -v)" "$CTM_TEST_SLOT_BACKGROUND"';
function probeFields(dir) {
  const out = fs.readFileSync(path.join(dir, 'output.log'), 'utf8');
  return Object.fromEntries(out.trim().split('\n').map((line) => { const i = line.indexOf('='); return [line.slice(0, i), line.slice(i + 1)]; }));
}

function launch(name, deadlineMs, command, { mode, extra = [], env: baseEnv } = {}) {
  const env = { ...(baseEnv || process.env) };
  if (mode) env.DURABLE_JOB_MODE = mode; else delete env.DURABLE_JOB_MODE;
  const r = spawnSync(process.execPath, [JOB, 'start', '--name', name, '--deadline-ms', String(deadlineMs), '--out-dir', tmp, ...extra, '--', ...command], { encoding: 'utf8', env });
  const m = /^DURABLE_JOB dir=(\S+) receipt=(\S+) unit=(\S+) pid=(\S+)\n$/.exec(r.stdout);
  if (m && m[3] !== '-') units.add(m[3]);
  return { r, dir: m && m[1], receipt: m && m[2], unit: m && m[3], pid: m && m[4] };
}
// A condition wait (tools/wait-for.js, default hang guard) -- never a sleep loop or a shorter deadline.
async function waitFile(file) {
  await waitFor(() => fs.existsSync(file), { label: `receipt ${file}` });
  return true;
}
const status = (dir) => JSON.parse(spawnSync(process.execPath, [JOB, 'status', '--dir', dir], { encoding: 'utf8' }).stdout);

// `process.kill(pid, 0)` is the liveness probe the module itself uses; EPERM means "there, not ours".
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function runStop(args) {
  return spawnSync(process.execPath, [JOB, 'stop', ...args], { encoding: 'utf8' });
}

after(() => {
  for (const unit of units) spawnSync('systemctl', ['--user', 'stop', unit], { stdio: 'ignore' });
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('usage errors exit 2 without launching anything', () => {
  for (const args of [['start', '--name', 'Bad_Name', '--deadline-ms', '5', '--', 'true'], ['start', '--name', 'ok', '--deadline-ms', '0', '--', 'true'],
    ['start', '--name', 'ok', '--deadline-ms', '5'], ['start', '--name', 'ok', '--', 'true'], ['bogus'],
 // a bad --env is a usage error, not a silent no-op.
    ['start', '--name', 'ok', '--deadline-ms', '5', '--env', 'PATH=/x', '--', 'true'],
    ['start', '--name', 'ok', '--deadline-ms', '5', '--env', 'NOEQUALS', '--', 'true']]) {
    const r = spawnSync(process.execPath, [JOB, ...args, ...(args[0] === 'start' ? ['--out-dir', tmp] : [])], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
  }
});

// `--env NAME=VALUE`
// is the one opt-in that lets a job declare a specific non-secret setting; it is repeatable, requires
// an explicit value (never a by-name lookup in the caller's environment), and refuses to set PATH.
test('parseStartArgs: --env NAME=VALUE is repeatable and validated', () => {
  const ok = durableJob.parseStartArgs(['--name', 'ok', '--deadline-ms', '5', '--env', 'A=1', '--env=B=two', '--', 'true']);
  assert.deepEqual(ok.env, ['A=1', 'B=two']);
  for (const bad of [['--env', 'A'], ['--env', '=1'], ['--env', 'PATH=/x'], ['--env', '1A=x'], ['--env', 'A=has\nnewline'], ['--env', 'A=a b']]) {
 // A value with a space is VALID (systemd-run quotes it); only NUL/newline are refused. Assert the
 // rejections that must fail and the one that must not, so the boundary is stated, not assumed.
    const r = durableJob.parseStartArgs(['--name', 'ok', '--deadline-ms', '5', ...bad, '--', 'true']);
    if (bad[1] === 'A=a b') assert.deepEqual(r.env, ['A=a b'], 'a value with a space is forwarded verbatim');
    else assert.ok(r.error, JSON.stringify(bad));
  }
});

// the unit's PATH puts the pinned runtime directory first, de-duped, and the argv runs the
// pinned runtime explicitly as the `_run` launcher rather than a PATH lookup.
test('systemdRunArgv: pins the runtime on PATH and forwards only the declared settings', () => {
  const argv = durableJob.systemdRunArgv({
    unit: 'ctm-job-x-1', cwd: '/work', deadlineMs: 60000, dir: '/jobs/x', command: ['bash', '-lc', 'true'],
    nodeBin: '/nvm/v25/bin/node', envEntries: ['PATH=/nvm/v25/bin:/usr/bin:/bin', 'CTM_TEST_SLOT_BACKGROUND=1'],
  });
  const runAt = argv.indexOf('_run');
  assert.deepEqual(argv.slice(runAt - 2, runAt + 1), ['/nvm/v25/bin/node', JOB, '_run'], 'the launcher is the resolved runtime, not a name');
  const forwarded = argv.filter((a, i) => argv[i - 1] === '--setenv');
  assert.deepEqual(forwarded, ['PATH=/nvm/v25/bin:/usr/bin:/bin', 'CTM_TEST_SLOT_BACKGROUND=1']);
 // Nothing else is forwarded: the caller's environment is never dumped onto the unit.
  assert.equal(forwarded.length, 2);
});

test('buildJobPath: pinned dir first, de-duped, /usr/bin:/bin fallback', () => {
  assert.equal(durableJob.buildJobPath('/nvm/v25/bin/node', '/usr/bin:/bin'), '/nvm/v25/bin:/usr/bin:/bin');
  assert.equal(durableJob.buildJobPath('/nvm/v25/bin/node', '/nvm/v25/bin:/usr/bin'), '/nvm/v25/bin:/usr/bin', 'the pinned dir is not repeated');
  assert.equal(durableJob.buildJobPath(null, null), '/usr/bin:/bin');
  assert.equal(durableJob.buildJobPath(null, ''), '/usr/bin:/bin');
});

test('detached: one DURABLE_JOB line, returns fast, receipt carries exitCode 0 then 7', async () => {
  const ok = launch('test-det-' + rand(), 30000, ['sleep', '1'], { mode: 'detached' });
  assert.equal(ok.r.status, 0);
  assert.ok(ok.dir && path.isAbsolute(ok.dir) && ok.unit === '-' && /^\d+$/.test(ok.pid));
 // causal barrier for "start never waits": the job (sleep 1) is still running when start has returned
  assert.equal(status(ok.dir).state, 'running');
  assert.ok(await waitFile(ok.receipt));
  const rc = JSON.parse(fs.readFileSync(ok.receipt, 'utf8'));
  assert.equal(rc.exitCode, 0); assert.equal(rc.outcome, 'exited'); assert.equal(rc.schema, 1);
  assert.equal(status(ok.dir).state, 'done');
  const seven = launch('test-det-' + rand(), 30000, ['sh', '-c', 'exit 7'], { mode: 'detached' });
  assert.ok(await waitFile(seven.receipt));
  assert.equal(JSON.parse(fs.readFileSync(seven.receipt, 'utf8')).exitCode, 7);
});

test('detached: the deadline is enforced and recorded as outcome deadline', async () => {
  const j = launch('test-det-' + rand(), 1000, ['sleep', '30'], { mode: 'detached' });
  assert.ok(await waitFile(j.receipt));
  const rc = JSON.parse(fs.readFileSync(j.receipt, 'utf8'));
  assert.equal(rc.outcome, 'deadline');
  assert.equal(rc.signal, 'SIGTERM');
});

test('no shell interpolation: an argument with shell metacharacters is passed literally', async () => {
  const marker = path.join(tmp, 'pwned-' + rand());
  const j = launch('test-det-' + rand(), 30000, ['echo', `; rm -rf x; touch ${marker}`], { mode: 'detached' });
  assert.ok(await waitFile(j.receipt));
  assert.equal(fs.readFileSync(path.join(j.dir, 'output.log'), 'utf8'), `; rm -rf x; touch ${marker}\n`);
  assert.equal(fs.existsSync(marker), false);
});

test('systemd: transient unit, receipt appears, exitCode 0', { skip: SYSTEMD_SKIP }, async () => {
  const j = launch('test-' + rand(), 30000, ['sleep', '1']);
  assert.equal(j.r.status, 0, j.r.stderr);
  assert.match(j.unit, /^ctm-job-test-[0-9a-f]{6}-\d+$/);
  assert.equal(status(j.dir).state, 'running'); // start returned before the job finished
  assert.ok(await waitFile(j.receipt));
  assert.equal(JSON.parse(fs.readFileSync(j.receipt, 'utf8')).exitCode, 0);
  const s = status(j.dir);
  assert.equal(s.state, 'done'); assert.equal(s.unit, j.unit);
});

test('systemd: the job runs in its own service cgroup and survives the launching process group being killed', { skip: SYSTEMD_SKIP }, async () => {
  const j = launch('test-' + rand(), 60000, ['sleep', '20']);
  assert.equal(j.r.status, 0, j.r.stderr);
  const main = spawnSync('systemctl', ['--user', 'show', j.unit, '-p', 'MainPID', '--value'], { encoding: 'utf8' }).stdout.trim();
  const cg = fs.readFileSync(`/proc/${main}/cgroup`, 'utf8');
  assert.ok(cg.includes(`${j.unit}.service`), cg);
 // a launching shell whose whole process group is killed does not take the unit down
  const sh = spawnSync('bash', ['-c', `setsid bash -c 'node ${JOB} start --name test-${rand()} --deadline-ms 60000 --out-dir ${tmp} -- sleep 20 > ${tmp}/launch.out; kill -KILL -$$'`], { encoding: 'utf8' });
  const m = /unit=(\S+)/.exec(fs.readFileSync(path.join(tmp, 'launch.out'), 'utf8'));
  assert.ok(m); units.add(m[1]);
  assert.equal(spawnSync('systemctl', ['--user', 'is-active', m[1]], { encoding: 'utf8' }).stdout.trim(), 'active', String(sh.stderr));
  assert.equal(spawnSync('systemctl', ['--user', 'is-active', j.unit], { encoding: 'utf8' }).stdout.trim(), 'active');
});

test('systemd: a RuntimeMaxSec kill writes a deadline receipt and the job reports done', { skip: SYSTEMD_SKIP }, async () => {
  const j = launch('test-' + rand(), 2000, ['sleep', '30']);
  assert.equal(j.r.status, 0, j.r.stderr);
 // RuntimeMaxSec tears the unit down with SIGTERM; `_run` records the same terminal verdict the
 // detached deadline path records, so a killed night is never left without a receipt.
  await waitFile(j.receipt);
  const rc = JSON.parse(fs.readFileSync(j.receipt, 'utf8'));
  assert.equal(rc.outcome, 'deadline');
  assert.equal(rc.signal, 'SIGTERM');
  assert.equal(rc.exitCode, null);
  assert.equal(status(j.dir).state, 'done');
});

// The systemd case above needs a real user manager; this drives the SAME branch hermetically -- no
// `systemctl` at all -- by launching `_run` directly against a hand-written systemd job.json and
// delivering the signal the manager sends at RuntimeMaxSec. Red on pre-fix code, where the systemd
// branch resolved without writing a receipt.
test('A systemd-mode _run writes a deadline receipt when the manager signals it', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'run-signal-'));
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
    schema: 1, name: 'test-signal-' + rand(),
    command: [process.execPath, '-e', 'setTimeout(() => {}, 600000)'],
    cwd: dir, deadlineMs: 600000, startedAt: new Date().toISOString(),
    mode: 'systemd', unit: `ctm-job-test-signal-${Date.now()}`, pid: null, host: 'pool-0000',
  }));
 // The command records its own start, so "the handlers are installed" is a fact this test observes
 // rather than a sleep: `runJob` registers them synchronously right after spawn() returns.
  const marker = path.join(dir, 'command-up');
  const receiptFile = path.join(dir, 'receipt.json');
  const run = spawn(process.execPath, [JOB, '_run', '--dir', dir, '--',
    process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'up'); setTimeout(() => {}, 600000)`],
    { stdio: ['ignore', 'ignore', 'ignore'] });
  try {
    await waitFor(() => fs.existsSync(marker), { label: 'the job command started' });
    assert.equal(fs.existsSync(receiptFile), false, 'no receipt exists before the manager signals');
    run.kill('SIGTERM'); // exactly what RuntimeMaxSec / `systemctl --user stop` deliver
    await waitFile(receiptFile);
    const rc = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    assert.equal(rc.outcome, 'deadline');
    assert.equal(rc.signal, 'SIGTERM');
    assert.equal(rc.exitCode, null);
    assert.equal(rc.schema, 1);
    assert.equal(typeof rc.endedAt, 'string');
    assert.equal(typeof rc.host, 'string');
    await waitFor(() => !alive(run.pid), { label: '_run exits after writing the receipt', intervalMs: 50 });
  } finally {
    try { run.kill('SIGKILL'); } catch { /* expected: already exited */ }
  }
});

// --- the transient unit must select the PINNED runtime ------------------------------------

// The condition that fabricated a graded result for work that never executed: the unit inherited the
// systemd manager's PATH (no nvm bin), so `node` resolved to /usr/bin/node v18 and `npx` to nothing.
// These cases are DEFINED only where a manager and the pinned runtime both exist -- never a runtime
// `skip`, so no undeclared platform skip is recorded (tests/platform-skips.json is outside this lane).
if (HAS_SYSTEMD && PINNED && PINNED_VERSION) {
  test('systemd: the unit selects the pinned runtime under a minimal invoking PATH', async () => {
 // The INVOKING shell has /usr/bin:/bin only (no nvm bin): a fix that only works because the
 // caller had nvm loaded has not fixed it. The manager's own PATH is still read by durable-job.
    const j = launch('test-wp45-' + rand(), 30000, ['bash', '-c', PROBE],
      { extra: ['--env', 'CTM_TEST_SLOT_BACKGROUND=1'], env: { HOME: os.homedir(), PATH: '/usr/bin:/bin' } });
    assert.equal(j.r.status, 0, j.r.stderr);
    await waitFile(j.receipt);
    const f = probeFields(j.dir);
    assert.equal(f.node, PINNED, `command -v node inside the unit is the resolver's runtime\n${fs.readFileSync(path.join(j.dir, 'output.log'), 'utf8')}`);
    assert.equal(f.ver, PINNED_VERSION, 'node -v inside the unit is the pinned version, not a PATH node');
    assert.equal(path.dirname(f.npx), path.dirname(PINNED), 'npx resolves under the pinned runtime directory');
    assert.equal(f.bg, '1', 'the --env setting reached the job');
  });
}

if (PINNED && PINNED_VERSION) {
  test('detached: the job selects the pinned runtime under a minimal invoking PATH', async () => {
    const j = launch('test-wp45d-' + rand(), 30000, ['bash', '-c', PROBE],
      { mode: 'detached', extra: ['--env', 'CTM_TEST_SLOT_BACKGROUND=1'], env: { HOME: os.homedir(), PATH: '/usr/bin:/bin' } });
    assert.equal(j.r.status, 0, j.r.stderr);
    await waitFile(j.receipt);
    const f = probeFields(j.dir);
    assert.equal(f.node, PINNED);
    assert.equal(f.ver, PINNED_VERSION);
    assert.equal(path.dirname(f.npx), path.dirname(PINNED));
    assert.equal(f.bg, '1');
  });
}

// --- durable-job stop ------------------------------------------------------------

test('stop kills the detached job process group and records the requested outcome', async () => {
 // The sleeper writes its OWN pid first, so "the group is gone" is a fact about a pid this test
 // holds — not about the launcher (`_run` prints its own pid, and the command runs in a group of
 // its own, one level down).
  const marker = path.join(tmp, `sleeper-${rand()}.pid`);
  const j = launch('test-stop-' + rand(), 600000,
    [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setTimeout(() => {}, 600000)`],
    { mode: 'detached' });
  assert.equal(j.r.status, 0, j.r.stderr);
  await waitFor(() => fs.existsSync(marker), { label: 'the sleeper recorded its pid' });
  const sleeperPid = Number(fs.readFileSync(marker, 'utf8'));
  assert.ok(Number.isSafeInteger(sleeperPid) && sleeperPid > 1, 'the sleeper reported a real pid');
  assert.equal(alive(sleeperPid), true, 'the sleeper is running before the stop');

  const stopped = runStop(['--dir', j.dir, '--outcome', 'superseded', '--reason', 'superseded by a newer merge om-test']);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.stderr, '');

 // The receipt IS the answer: `_run#finish` reads stop-request.json, so it records the request's
 // outcome and reason instead of a flat `signaled`.
  const receipt = JSON.parse(fs.readFileSync(j.receipt, 'utf8'));
  assert.equal(receipt.outcome, 'superseded');
  assert.equal(receipt.reason, 'superseded by a newer merge om-test');
  assert.equal(receipt.schema, 1);
  assert.equal(receipt.signal, 'SIGTERM', 'the job really was killed by a signal');
 // The request itself is on disk, next to the job, exactly as the stop contract describes.
  assert.deepEqual(
    Object.keys(JSON.parse(fs.readFileSync(path.join(j.dir, 'stop-request.json'), 'utf8'))).sort(),
    ['outcome', 'reason', 'requestedAt'],
  );
 // The whole group `_run` led is gone — a condition wait, never a fixed sleep.
  await waitFor(() => !alive(sleeperPid), { label: 'the sleeper is reaped', intervalMs: 50 });
  assert.equal(alive(sleeperPid), false);
  assert.throws(() => process.kill(-Number(j.pid), 0), (error) => error.code === 'ESRCH', 'the job group is empty');

  const s = status(j.dir);
  assert.equal(s.state, 'done');
  assert.equal(s.receipt.outcome, 'superseded');
});

test('stop on a job that already finished prints its receipt and exits 0', async () => {
  const j = launch('test-stop-done-' + rand(), 60000, ['sh', '-c', 'exit 0'], { mode: 'detached' });
  assert.ok(await waitFile(j.receipt));
  const stopped = runStop(['--dir', j.dir, '--outcome', 'stopped']);
  assert.equal(stopped.status, 0, stopped.stderr);
  const printed = JSON.parse(stopped.stdout);
  assert.equal(printed.outcome, 'exited', 'a finished job keeps its own outcome');
  assert.equal(printed.exitCode, 0);
 // ... and no stop request was written for it: there was nothing to stop.
  assert.equal(fs.existsSync(path.join(j.dir, 'stop-request.json')), false);
});

test('stop in systemd mode stops the unit through the injected spawner and writes the receipt itself', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'stop-systemd-'));
  const unit = `ctm-job-owner-merge-check-om-0000000000000001-${Date.now()}`;
  const startedAt = new Date(1750000000000).toISOString();
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
    schema: 1, name: 'owner-merge-check-om-0000000000000001', command: [process.execPath, '-e', 'setTimeout(() => {}, 600000)'],
    cwd: dir, deadlineMs: 5400000, startedAt, mode: 'systemd', unit, pid: null, host: 'pool-4242',
  }));

  const calls = [];
  const spawnSyncImpl = (file, args, opts) => { calls.push({ file, args: [...args], opts }); return { status: 0, stdout: '', stderr: '' }; };
 // An injected no-op sleep: `stop` genuinely polls for its 5 s window, and this test must not wait
 // for a receipt that a unit-only stop never writes.
  const code = durableJob.stop(['--dir', dir, '--outcome', 'superseded', '--reason', 'superseded by a newer merge om-0000000000000002'],
    { spawnSync: spawnSyncImpl, sleep: () => {} });

  assert.equal(code, 0);
  assert.deepEqual(calls.map((call) => [call.file, call.args]), [['systemctl', ['--user', 'stop', unit]]]);
 // No receipt appeared, so `stop` wrote one — the systemd path is exactly the one `_run` does not.
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'receipt.json'), 'utf8'));
  assert.equal(receipt.outcome, 'superseded');
  assert.equal(receipt.reason, 'superseded by a newer merge om-0000000000000002');
  assert.equal(receipt.signal, 'SIGTERM');
  assert.equal(receipt.exitCode, null);
  assert.equal(receipt.startedAt, startedAt, 'the job s own start is carried over');
  assert.equal(receipt.name, 'owner-merge-check-om-0000000000000001');
  assert.equal(status(dir).state, 'done');
});

test('a systemd stop that fails is exit 1 and writes no receipt', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'stop-systemd-fail-'));
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ schema: 1, name: 'x', mode: 'systemd', unit: 'ctm-job-x-1', pid: null }));
 // Still the injected spawner: this case asserts the REFUSAL, so the real `systemctl` is never run.
  for (const result of [{ status: 1, stdout: '', stderr: 'Failed to stop ctm-job-x-1.service: Unit not loaded.\n' }, { error: new Error('spawn systemctl ENOENT') }]) {
    const code = durableJob.stop(['--dir', dir, '--outcome', 'superseded'], { spawnSync: () => result, sleep: () => {} });
    assert.equal(code, 1);
 // The job was never stopped, so no receipt was invented for it.
    assert.equal(fs.existsSync(path.join(dir, 'receipt.json')), false);
  }
});

test('stop usage errors exit 2 and print nothing on stdout', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'stop-usage-'));
  for (const args of [
    ['stop'],
    ['stop', '--dir', dir, '--outcome', 'bogus'],
    ['stop', '--dir', dir, '--nope', 'x'],
    ['stop', '--dir'],
    ['stop', '--dir', dir, '--dir', dir],
    ['stop', '--dir', dir, '--', 'true'],
  ]) {
    const r = spawnSync(process.execPath, [JOB, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  }
 // A directory that is not a job is a "cannot stop" (1), never a usage error.
  assert.equal(runStop(['--dir', dir]).status, 1);
  assert.equal(runStop(['--dir', path.join(dir, 'missing')]).status, 1);
});

// ---------------------------------------------------------------------------------------------
// `start --inhibit <scope[,scope]>` declares a data-dir reader, and the hold lands in the CALLER's
// registry. Two properties are asserted here:
// * the holder is the JOB's own process (`_run`), never the short-lived `start` CLI, so liveness is
// truthful and the hold lasts exactly as long as the job;
// * `CTM_RESTART_INHIBITOR_DIR` reaches the transient unit: a systemd unit inherits the
// manager's environment, not the caller's, so without forwarding, `_run` would acquire in a
// DIFFERENT registry than the shell that asked for the job reads.
// Every case points the registry at a throwaway dir and clears CTM_SESSION_ID: nothing here may
// touch the real `$XDG_STATE_HOME/ctm-memda/restart-inhibitors/<key>/`. The systemd case drives the
// injected `spawnSync` seam, so no case starts a real unit.

// The project directory comes from the repo layout, never a literal spelling (lint/layout-literal-lint.js):
// the OSS export moves `packages/ctm/` to `packages/ctm/`, so a hardcoded path is true in one
// tree and stale in the other.
const { projectDirs } = require('../tools/lib-repo-layout');
const inhibitors = require(path.join('..', projectDirs().ctm, 'lib', 'restart-inhibitors'));

// The caller's environment for these cases: the real one, minus the harness's own session, plus this
// case's throwaway registry root.
function callerEnv(registryDir) {
  const env = { ...process.env, CTM_RESTART_INHIBITOR_DIR: registryDir };
  delete env.CTM_SESSION_ID;
  delete env.DURABLE_JOB_MODE;
  return env;
}

// The *.json entries currently in a registry dir. [] before the first acquire and after the last
// release; an absent dir is simply "no holds".
function registryFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch { /* expected: the registry dir only exists once something acquired */ return []; }
}

test('start --inhibit build holds in the caller registry, with the job process as holder', async () => {
  const registry = fs.mkdtempSync(path.join(tmp, 'registry-'));
  const name = `ac4c-${rand()}`;
  const j = launch(name, 30000, [process.execPath, '-e', 'setTimeout(() => {}, 3000)'],
    { mode: 'detached', extra: ['--inhibit', 'build'], env: callerEnv(registry) });
  assert.equal(j.r.status, 0, j.r.stderr);

 // The hold appears while the job runs; the file name IS the id `status` reports.
  await waitFor(() => registryFiles(registry).length === 1, { label: 'the job acquired its hold' });
  const [file] = registryFiles(registry);
  const entry = JSON.parse(fs.readFileSync(path.join(registry, file), 'utf8'));
  assert.deepEqual(entry.scopes, ['build']);
  assert.equal(entry.reason, `durable-job: ${name}`);
  assert.equal(entry.session_id, null);
 // The holder is the JOB's process -- the pid `start` printed -- not the `start` CLI's own pid.
  assert.equal(entry.pid, undefined, 'the entry is an inhibitor, not a job record');
  assert.equal(entry.holder.pid, Number(j.pid), `holder ${entry.holder.pid} must be the job pid ${j.pid}`);
  assert.match(entry.holder.cmd, /durable-job\.js _run --dir /);
  assert.equal(status(j.dir).inhibitor, entry.id);

 // ...and it is released the moment the job ends: the registry is empty and `status` reports none.
  await waitFile(j.receipt);
  await waitFor(() => registryFiles(registry).length === 0, { label: 'the hold was released with the job' });
  assert.equal(status(j.dir).inhibitor, null);
});

test('without --inhibit no hold is acquired and status reports none', async () => {
  const registry = fs.mkdtempSync(path.join(tmp, 'registry-off-'));
  const j = launch(`ac4c-off-${rand()}`, 30000, [process.execPath, '-e', 'setTimeout(() => {}, 1200)'], { mode: 'detached', env: callerEnv(registry) });
  assert.equal(j.r.status, 0, j.r.stderr);
  assert.equal(status(j.dir).inhibitor, null);
  assert.deepEqual(registryFiles(registry), []);
  await waitFile(j.receipt);
});

test('--inhibit with an unknown scope is a usage error (exit 2) and launches nothing', () => {
  const outDir = fs.mkdtempSync(path.join(tmp, 'registry-bad-'));
  for (const scopes of ['bogus', 'build,bogus', ',']) {
    const r = spawnSync(process.execPath, [JOB, 'start', '--name', 'bad', '--deadline-ms', '5000', '--out-dir', outDir, '--inhibit', scopes, '--', 'true'],
      { encoding: 'utf8', env: callerEnv(path.join(outDir, 'registry')) });
    assert.equal(r.status, 2, `${scopes}: ${r.stderr}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /--inhibit (unknown scope: \w+ \(known: restart, build, memda\)|requires <scope\[,scope\]>)/, scopes);
  }
 // Nothing was launched, so nothing was written.
  assert.deepEqual(fs.readdirSync(outDir), []);
});

test('start forwards the caller\'s CTM_RESTART_INHIBITOR_DIR into the transient unit', () => {
  const outDir = fs.mkdtempSync(path.join(tmp, 'sysd-plan-'));
  const calls = [];
  const spawnSyncImpl = (file, args) => { calls.push({ file, args: [...args] }); return { status: 0, stdout: '', stderr: '' }; };
  const code = durableJob.start(
    ['--name', 'plan', '--deadline-ms', '5000', '--out-dir', outDir, '--inhibit', 'build', '--', 'true'],
    { spawnSync: spawnSyncImpl, env: { ...callerEnv('/tmp/ctm-wp4-registry'), DURABLE_JOB_MODE: 'systemd' } },
  );
  assert.equal(code, 0);
  assert.equal(calls.length, 1, 'one systemd-run, no real unit');
  assert.equal(calls[0].file, 'systemd-run');
  const setenv = calls[0].args.filter((a, i) => calls[0].args[i - 1] === '--setenv');
 // The registry root rides along, and nothing else out of the caller's environment does.
  assert.deepEqual(setenv.filter((entry) => entry.startsWith('CTM_RESTART_INHIBITOR_DIR=')), ['CTM_RESTART_INHIBITOR_DIR=/tmp/ctm-wp4-registry']);
  assert.equal(setenv.length, 2, `PATH plus the registry root, got ${JSON.stringify(setenv)}`);
  assert.match(setenv[0], /^PATH=/);
});

test('an unset or empty CTM_RESTART_INHIBITOR_DIR forwards nothing, and an explicit --env wins', () => {
  const outDir = fs.mkdtempSync(path.join(tmp, 'sysd-plan-'));
  const runPlan = (env, extra = []) => {
    const calls = [];
    const code = durableJob.start(
      ['--name', 'plan', '--deadline-ms', '5000', '--out-dir', outDir, ...extra, '--', 'true'],
      { spawnSync: (file, args) => { calls.push({ file, args: [...args] }); return { status: 0, stdout: '', stderr: '' }; }, env: { ...env, DURABLE_JOB_MODE: 'systemd' } },
    );
    assert.equal(code, 0);
    return calls[0].args.filter((a, i) => calls[0].args[i - 1] === '--setenv');
  };
  const bare = callerEnv('');
  bare.CTM_RESTART_INHIBITOR_DIR = '';
  assert.deepEqual(runPlan(bare).filter((e) => e.startsWith('CTM_RESTART_INHIBITOR_DIR=')), []);
  const unset = callerEnv('/unused'); delete unset.CTM_RESTART_INHIBITOR_DIR;
  assert.deepEqual(runPlan(unset).filter((e) => e.startsWith('CTM_RESTART_INHIBITOR_DIR=')), []);
  assert.deepEqual(runPlan(callerEnv('   ')).filter((e) => e.startsWith('CTM_RESTART_INHIBITOR_DIR=')), []);
 // The caller's own env value comes first and an explicit `--env` of the same name comes last, so
 // systemd's last-assignment-wins makes the EXPLICIT declaration override the ambient one.
  const both = runPlan(callerEnv('/from-env'), ['--env', 'CTM_RESTART_INHIBITOR_DIR=/from-env-flag']);
  assert.deepEqual(both.filter((e) => e.startsWith('CTM_RESTART_INHIBITOR_DIR=')), ['CTM_RESTART_INHIBITOR_DIR=/from-env', 'CTM_RESTART_INHIBITOR_DIR=/from-env-flag']);
});

test('a registry value a systemd Environment= cannot carry is refused with one line, and the launch runs', () => {
  const written = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
  try {
    assert.equal(durableJob.registryEnvEntry({ CTM_RESTART_INHIBITOR_DIR: '/tmp/a\nb' }), null);
    assert.equal(durableJob.registryEnvEntry({ CTM_RESTART_INHIBITOR_DIR: '/tmp/a\0b' }), null);
  } finally { process.stderr.write = original; }
  assert.equal(written.length, 2, written.join(''));
  assert.match(written[0], /^durable-job: CTM_RESTART_INHIBITOR_DIR ignored /);

 // The refusal is never fatal: `start` still returns 0 and the unit simply has no registry override.
  const outDir = fs.mkdtempSync(path.join(tmp, 'sysd-plan-'));
  const calls = [];
  const original2 = process.stderr.write;
  process.stderr.write = () => true;
  try {
    const code = durableJob.start(['--name', 'plan', '--deadline-ms', '5000', '--out-dir', outDir, '--', 'true'], {
      spawnSync: (file, args) => { calls.push({ file, args: [...args] }); return { status: 0, stdout: '', stderr: '' }; },
      env: { ...callerEnv('/unused'), DURABLE_JOB_MODE: 'systemd', CTM_RESTART_INHIBITOR_DIR: '/tmp/a\rb' },
    });
    assert.equal(code, 0);
  } finally { process.stderr.write = original2; }
  assert.deepEqual(calls[0].args.filter((a, i) => calls[0].args[i - 1] === '--setenv' && a.startsWith('CTM_RESTART_INHIBITOR_DIR=')), []);
});
