'use strict';

// Regression for a load-then-fail recovery gap: an external `launchctl bootout`
// (a plist reload) UNLOADS com.memda.server. KeepAlive has nothing to respawn and a
// `kickstart`-only self-recovery silently no-ops on an unloaded job, leaving CTM dead.
// The recovery script must BOOTSTRAP an unloaded job, while still kickstarting a parked
// one, honoring a no-respawn sentinel, and never resurrecting an uninstall (plist removed).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');
const {
  buildRestartRecoveryScript,
  isLaunchdManagedPrimary,
  noRespawnSentinelPath,
  plistPathForLabel,
} = require('../lib/launchd-recovery');

const BASE = { port: 3456, uid: 54321, label: 'com.memda.server', plistPath: '/p/com.memda.server.plist', sentinelPath: '/s/.ctm-no-respawn' };

test('script kickstarts a parked (loaded, no pid) job', () => {
  const s = buildRestartRecoveryScript(BASE);
  // Loaded branch: print succeeds, and only kickstart when there is no running pid.
  assert.match(s, /launchctl print "\$svc" >\/dev\/null 2>&1/);
  assert.match(s, /grep -qE 'pid = \[1-9\]'/);
  assert.match(s, /launchctl kickstart -k "\$svc"/);
});

test('script BOOTSTRAPS an unloaded job (the bootout case) then kickstarts', () => {
  const s = buildRestartRecoveryScript(BASE);
  assert.match(s, /launchctl bootstrap "gui\/54321" "\$plist"/);
  // bootstrap is the else-branch of the loaded check (i.e. job not found = unloaded).
  assert.match(s, /elif \[ -n "\$plist" \] && \[ -f "\$plist" \]; then/);
});

test('an unloaded job whose plist is gone (uninstall) is NOT resurrected', () => {
  const s = buildRestartRecoveryScript(BASE);
  // The bootstrap branch is guarded on the plist still existing on disk.
  assert.match(s, /elif \[ -n "\$plist" \] && \[ -f "\$plist" \]; then\s+launchctl bootstrap/);
});

test('the no-respawn sentinel aborts recovery up front and every iteration', () => {
  const s = buildRestartRecoveryScript(BASE);
  const sentinelChecks = s.match(/if \[ -n "\$sentinel" \] && \[ -f "\$sentinel" \]; then exit 0; fi;/g) || [];
  assert.ok(sentinelChecks.length >= 2, `expected an upfront + per-iteration sentinel check, saw ${sentinelChecks.length}`);
});

test('health success exits the helper as a no-op (clean reload)', () => {
  const s = buildRestartRecoveryScript(BASE);
  assert.match(s, /curl -sf -m2 "http:\/\/localhost:3456\/api\/health" >\/dev\/null 2>&1; then exit 0/);
});

test('a hostile label is rejected to the safe default (never reaches sh)', () => {
  const s = buildRestartRecoveryScript({ ...BASE, label: 'evil; rm -rf ~' });
  assert.doesNotMatch(s, /rm -rf/);
  assert.match(s, /svc='gui\/54321\/com\.memda\.server'/);
});

test('a path payload is single-quote escaped — running the assignment executes nothing', () => {
  const { execFileSync } = require('node:child_process');
  // If the single-quoting were unsafe, this payload would break out and run `echo PWNED`.
  const payload = "/tmp/x'; echo PWNED; '";
  const s = buildRestartRecoveryScript({ ...BASE, sentinelPath: payload });
  const assignPrefix = s.split(' for i in ')[0]; // the `sentinel=…; plist=…; svc=…; …` head
  // If the embedded `echo PWNED` had executed, its output would prepend to the printf result
  // (out !== payload); the var holding the EXACT literal proves the quoting contained it.
  const out = execFileSync('/bin/sh', ['-c', `${assignPrefix} printf '%s' "$sentinel"`], { encoding: 'utf8' });
  assert.equal(out, payload, 'the sentinel var must hold the exact literal payload — nothing executed');
});

test('a non-integer uid is rejected (never reaches sh)', () => {
  assert.throws(() => buildRestartRecoveryScript({ ...BASE, uid: 'not-a-uid' }), /integer uid/);
});

test('grace + iteration bounds are clamped sanely', () => {
  const s = buildRestartRecoveryScript({ ...BASE, maxIterations: 5, graceIterations: 999 });
  // maxIterations floored to 10; grace clamped below max.
  assert.match(s, /seq 1 10/);
  assert.match(s, /\$i" -gt 9 /);
});

test('path helpers resolve under HOME', () => {
  const env = { HOME: '/Users/example-test' };
  assert.equal(noRespawnSentinelPath(env), path.join('/Users/example-test', '.memda', 'logs', '.ctm-no-respawn'));
  assert.equal(plistPathForLabel('com.memda.server', env), path.join('/Users/example-test', 'Library', 'LaunchAgents', 'com.memda.server.plist'));
});

test('launchd recovery is impossible in a dev instance even if the parent exported the managed flag', () => {
  assert.equal(isLaunchdManagedPrimary({ CTM_MANAGED_BY_LAUNCHD: '1' }), true);
  assert.equal(isLaunchdManagedPrimary({ CTM_MANAGED_BY_LAUNCHD: '1', DEV_CTM_PORT: '4910' }), false);
  assert.equal(isLaunchdManagedPrimary({ CTM_MANAGED_BY_LAUNCHD: '0' }), false);
});

// ──
// The recovery script gets the OLD primary's pid. If that exact process (same pid AND same
// `ps -o lstart=`) is still alive after exitGraceIterations seconds, it is SIGKILLed -- an
// exited process still alive inside a worker join would otherwise keep launchd from respawning
// it, leaving CTM dark.
//
// Only the test's OWN `sleep` children are ever killed, by exact pid, and `launchctl` / `curl` are
// PATH stubs: nothing here touches a real launchd label (per the implementation rules).

function writeStub(dir, name, body) {
  const stubPath = path.join(dir, name);
  fs.writeFileSync(stubPath, body, { mode: 0o755 });
  return stubPath;
}

// A loaded, parked job would be kickstarted; `pid = 99999` makes grep -qE 'pid = [1-9]' hit, so the
// existing kickstart branch stays inert and the loop keeps running (the recovery script's real
// "old process still listed" state).
const LAUNCHCTL_STUB = '#!/bin/sh\necho "state = running"\nprintf "\\tpid = 99999\\n"\nexit 0\n';
// The loop calls `curl` exactly once per iteration, after the force-kill check. This failing stub
// appends one line per call -- `alive`/`dead` for $VICTIM_PID as seen by the real /bin/ps (never a
// PATH-stubbed `ps`) -- so tests count iterations instead of reading a clock.
const CURL_FAIL_STUB = [
  '#!/bin/sh',
  's=$(/bin/ps -o stat= -p "${VICTIM_PID:-0}" 2>/dev/null)',
  'case "$s" in ""|Z*) state=dead;; *) state=alive;; esac',
  'echo "$state" >> "$(dirname "$0")/curl.log"',
  'exit 7',
  '',
].join('\n');
const CURL_OK_STUB = '#!/bin/sh\nexit 0\n';

// `ps` stub: a DIFFERENT `lstart` on the second call -- the reused-pid simulation of. The
// first call is the prologue's (the old process is alive then); the second is the loop's (pid has
// been reused by an unrelated process).
const PS_CHANGING_STUB = [
  '#!/bin/sh',
  'count_file="$(dirname "$0")/ps.count"',
  'n=0',
  '[ -f "$count_file" ] && n=$(cat "$count_file")',
  'n=$((n + 1))',
  'echo "$n" > "$count_file"',
  'if [ "$n" -eq 1 ]; then echo "Thu Nov 10 00:25:40 2026"; else echo "Fri Nov 11 09:00:00 2026"; fi',
  '',
].join('\n');

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); });
}

function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

// Waits (on iterations, never a clock budget) until the loop has run `n` curl calls, i.e. finished
// `n` iterations; returns the per-iteration victim states.
async function waitForIterations(stubDir, n) {
  const log = path.join(stubDir, 'curl.log');
  await waitFor(() => readLines(log).length >= n, { label: `${n} recovery-loop iterations` });
  return readLines(log);
}

// Runs the generated script with `stubDir` prepended to PATH; returns the helper child.
function runRecoveryScript(script, stubDir, cwd, victimPid = 0) {
  return spawn('/bin/sh', ['-c', script], {
    env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}`, VICTIM_PID: String(victimPid) },
    cwd,
    stdio: 'ignore',
  });
}

test('a wedged old pid (same start time) is SIGKILLed after the exit grace, with one ledger line', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recovery-kill-'));
  const stubDir = path.join(dir, 'stub');
  fs.mkdirSync(stubDir);
  writeStub(stubDir, 'launchctl', LAUNCHCTL_STUB);
  writeStub(stubDir, 'curl', CURL_FAIL_STUB);
  const ledgerPath = path.join(dir, 'restart-ledger.jsonl');

  const victim = spawn('/bin/sleep', ['600'], { stdio: 'ignore' });
  t.after(() => { try { victim.kill('SIGKILL'); } catch { /* expected: already killed by the script */ } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const script = buildRestartRecoveryScript({
    ...BASE,
    oldPid: victim.pid,
    exitGraceIterations: 3,
    maxIterations: 10,
    ledgerPath,
    restartId: 'restart-test-1',
  });
  const helper = runRecoveryScript(script, stubDir, dir, victim.pid);
  t.after(() => { try { helper.kill('SIGKILL'); } catch { /* expected: helper already exited */ } });

  const exit = await waitForExit(victim);
  assert.equal(exit.signal, 'SIGKILL', `the old pid must die by signal, saw ${JSON.stringify(exit)}`);
  // Iterations 1..3 (the grace) see it alive; iteration 4 kills it before its curl call.
  const states = await waitForIterations(stubDir, 4);
  assert.deepEqual(states.slice(0, 4), ['alive', 'alive', 'alive', 'dead'],
    'the kill comes exactly on the first iteration after the 3-iteration grace');

  await waitFor(() => readLines(ledgerPath).length > 0, { label: 'the force-kill ledger line' });
  const lines = readLines(ledgerPath);
  assert.equal(lines.length, 1, `exactly one ledger line, saw ${JSON.stringify(lines)}`);
  const record = JSON.parse(lines[0]);
  assert.equal(record.stage, 'old_process_force_killed');
  assert.equal(record.restartId, 'restart-test-1');
  assert.equal(record.oldPid, victim.pid);
  assert.equal(record.exitCause, 'force-killed');
  assert.equal(record.graceSec, 3);
  assert.equal(record.method, 'api');
  assert.ok(!Number.isNaN(Date.parse(record.at)), `at is an ISO timestamp, saw ${record.at}`);
});

test('an old pid that exits before the grace is never killed and writes no ledger line', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recovery-clean-'));
  const stubDir = path.join(dir, 'stub');
  fs.mkdirSync(stubDir);
  writeStub(stubDir, 'launchctl', LAUNCHCTL_STUB);
  writeStub(stubDir, 'curl', CURL_FAIL_STUB);
  const ledgerPath = path.join(dir, 'restart-ledger.jsonl');

  const victim = spawn('/bin/sleep', ['1'], { stdio: 'ignore' });
  t.after(() => { try { victim.kill('SIGKILL'); } catch { /* expected: exited on its own */ } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const script = buildRestartRecoveryScript({
    ...BASE, oldPid: victim.pid, exitGraceIterations: 3, maxIterations: 10, ledgerPath, restartId: 'restart-test-2',
  });
  const helper = runRecoveryScript(script, stubDir, dir, victim.pid);
  t.after(() => { try { helper.kill('SIGKILL'); } catch { /* expected: helper already exited */ } });

  const exit = await waitForExit(victim);
  assert.equal(exit.signal, null, 'the short-lived child exits by itself, never by a signal');
  assert.equal(exit.code, 0);

  // Run past the force-kill iteration (i = 4) so a wrong implementation would have fired.
  await waitForIterations(stubDir, 5);
  assert.equal(fs.existsSync(ledgerPath), false, 'a clean exit writes no ledger line');
});

test('a reused pid (start time differs on the second ps call) is never killed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recovery-reuse-'));
  const stubDir = path.join(dir, 'stub');
  fs.mkdirSync(stubDir);
  writeStub(stubDir, 'launchctl', LAUNCHCTL_STUB);
  writeStub(stubDir, 'curl', CURL_FAIL_STUB);
  writeStub(stubDir, 'ps', PS_CHANGING_STUB);
  const ledgerPath = path.join(dir, 'restart-ledger.jsonl');

  const victim = spawn('/bin/sleep', ['600'], { stdio: 'ignore' });
  t.after(() => { try { victim.kill('SIGKILL'); } catch { /* expected: still the test's own child */ } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const script = buildRestartRecoveryScript({
    ...BASE, oldPid: victim.pid, exitGraceIterations: 3, maxIterations: 10, ledgerPath, restartId: 'restart-test-3',
  });
  const helper = runRecoveryScript(script, stubDir, dir, victim.pid);
  t.after(() => { try { helper.kill('SIGKILL'); } catch { /* expected: helper already exited */ } });

  // Run past the force-kill iteration (i = 4): the real /bin/ps in the curl stub sees it alive.
  const states = await waitForIterations(stubDir, 5);
  assert.deepEqual(states.slice(0, 5), ['alive', 'alive', 'alive', 'alive', 'alive']);
  assert.doesNotThrow(() => process.kill(victim.pid, 0), 'a pid whose start time changed is never killed');
  assert.equal(fs.existsSync(ledgerPath), false, 'a reused pid writes no ledger line');
});

test('a hostile oldPid omits the whole force-kill branch (never reaches sh)', () => {
  const s = buildRestartRecoveryScript({ ...BASE, oldPid: '1; rm -rf /', restartId: 'restart-x', ledgerPath: '/tmp/l.jsonl' });
  assert.doesNotMatch(s, /rm -rf/);
  assert.doesNotMatch(s, /\bkill -9\b/);
  assert.doesNotMatch(s, /old_start=|oldstart=/);
});

test('a hostile restartId leaves rid empty, and a quoted ledger path stays one sh word', () => {
  const hostileId = buildRestartRecoveryScript({ ...BASE, oldPid: 4242, restartId: "x'y", ledgerPath: '/tmp/l.jsonl' });
  assert.match(hostileId, /old=4242;/);
  assert.doesNotMatch(hostileId, /x'y/, 'the raw restartId text never reaches the script');
  assert.match(hostileId, /rid='';/, 'a restartId outside [A-Za-z0-9-]{1,80} is dropped');

  // The ledger path is single-quoted with the existing _shSingleQuote helper: prove the var holds
  // the exact literal (nothing escaped it) by running the head assignment.
  const { execFileSync } = require('node:child_process');
  const payload = "/tmp/x'; echo PWNED; '";
  const quoted = buildRestartRecoveryScript({ ...BASE, oldPid: 4242, restartId: 'restart-y', ledgerPath: payload });
  const assignPrefix = quoted.split(' for i in ')[0];
  const out = execFileSync('/bin/sh', ['-c', `${assignPrefix} printf '%s' "$ledger"`], { encoding: 'utf8' });
  assert.equal(out, payload, 'the ledger var holds the exact literal payload — nothing executed');
});

test('running the generated script creates no stray files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-recovery-inject-'));
  const cwd = path.join(dir, 'cwd');
  const stubDir = path.join(dir, 'stub');
  fs.mkdirSync(cwd);
  fs.mkdirSync(stubDir);
  writeStub(stubDir, 'launchctl', LAUNCHCTL_STUB);
  writeStub(stubDir, 'curl', CURL_OK_STUB); // succeeds → the script exits on its first iteration
  const ledgerPath = path.join(dir, "ledger'; touch LEDGERPWNED; '");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Both hostile values are neutralised: `oldPid` drops the force-kill branch, the ledger path is
  // single-quoted. `curl` succeeding means the run is bounded to ~1 s.
  const script = buildRestartRecoveryScript({
    ...BASE, oldPid: '1; touch OLDPWNED', restartId: "z'; touch RIDPWNED; '", ledgerPath,
  });
  const helper = runRecoveryScript(script, stubDir, cwd);
  t.after(() => { try { helper.kill('SIGKILL'); } catch { /* expected: helper already exited */ } });
  const exit = await waitForExit(helper);
  assert.equal(exit.code, 0, 'the script exits 0 when the health check succeeds');

  assert.deepEqual(fs.readdirSync(cwd), [], 'no stray files in the working directory');
  assert.equal(fs.existsSync(path.join(dir, 'OLDPWNED')), false);
  assert.equal(fs.existsSync(path.join(dir, 'RIDPWNED')), false);
  assert.equal(fs.existsSync(path.join(dir, 'LEDGERPWNED')), false);
  assert.equal(fs.existsSync(path.join(dir, 'PWNED')), false);
});

test('the default exit grace is 10 iterations, clamped to [3, maxIter - 1]', () => {
  // The force-kill branch's `[ "$i" -gt N ]` is the first one in the script (the kickstart grace is
  // the second), so the first match is the exit grace.
  const exitGraceOf = (opts) => {
    const match = /"\$i" -gt (\d+) \]/.exec(buildRestartRecoveryScript({ ...BASE, oldPid: 9, ...opts }));
    return match ? Number(match[1]) : null;
  };
  assert.equal(exitGraceOf({}), 10, 'default 10');
  assert.equal(exitGraceOf({ exitGraceIterations: 1 }), 3, 'clamped up to 3');
  assert.equal(exitGraceOf({ exitGraceIterations: 999 }), 59, 'clamped to maxIter - 1 (default maxIter 60)');
  assert.equal(exitGraceOf({ exitGraceIterations: 999, maxIterations: 10 }), 9, 'clamped to maxIter - 1');
  assert.equal(exitGraceOf({ exitGraceIterations: '4' }), 4, 'a numeric string is accepted');
  assert.match(buildRestartRecoveryScript({ ...BASE, oldPid: '2' }), /old=2;/, 'a numeric string pid is accepted');
});
