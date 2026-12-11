'use strict';
// @test-inputs: ../packages/ctm/tests-integration/browser-use-adapter.chromium.test.js ../packages/ctm/tests-integration/browser-auth-handoff.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFile, spawn } = require('node:child_process');
const { TestProcessLauncher, ChildProcessRegistry, spawnDetachedWithSignalForwarding, parseTapRecords, classifyAttempt } = require('../tools/test-process-launcher');
const { TestResourceScheduler } = require('../tools/test-resource-scheduler');
const { runProjectTestFiles, shadowCompareAttemptVerdict } = require('../tools/test-runner-adapter');
const { waitFor, hangGuardMsFor } = require('../tools/wait-for');
function inheritedProducerEnv() {
  return { PATH: process.env.PATH, ...Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.startsWith('CTM_TEST_BROKER_') || key === 'CTM_TEST_SLOT_RESERVATION')) };
}
function writeFixture(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
// ---------------------------------------------------------------------------
// The green-result cache pre-check/post-record wired into _runFile, covering
// "No-spawn on hit" / "Cross-worktree hit" / "Cache verdict semantics".
// ---------------------------------------------------------------------------
const resultCacheLib = require('../tools/test-result-cache');
function publicationWorld(t, label, failing) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `launcher-publication-${label}-`)));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'world'); fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, 'tests-integration'));
  const file = writeFixture(root, 'tests-integration/a-native.test.js', `require('node:test')('native publication identity', () => { ${failing ? "require('node:assert/strict').fail('native publication failure');" : ''} });\n`);
  const resultPath = path.join(base, 'source.json');
  return { base, root, file, resultPath, options: { project: 'root', rootDir: root, runRoot: path.join(base, 'run'), lane: 'integration', mode: 'development',
    files: [{ file, resources: ['pure'], attempts: 1, cache: { eligible: true, digest: 'a'.repeat(64) } }], baseEnv: inheritedProducerEnv(),
    tree: 'b'.repeat(40), artifactDigest: 'c'.repeat(64), resultPath } };
}
// ─────────────────────────────────────────────────────────────────────────────────────────────
// tools/bounded.js -- the deadline wrapper a launcher puts around an agent's background command
// so the shell can never outlive the lifetime it declared. Real child processes throughout; every
// wait is a handshake file written by the child or a pid probe, never an elapsed-time assertion.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const BOUNDED_CLI = path.join(__dirname, '..', 'tools', 'bounded.js');
const PARENT_WATCHDOG_MODULE = require.resolve('../tools/lib-test-parent-watchdog');
const { parseBoundedArgs, outcomeFor, BOUNDED_MAX_MS, BOUNDED_MAX_GRACE_MS } = require('../tools/bounded');
// The two stderr formats, used to assert the bounded contract on every run that spawned.
const BOUNDED_START_LINE = /^\[bounded\] start label=".*" deadlineMs=(\d+) graceMs=(\d+) pgid=(\d+|null)$/;
const BOUNDED_END_LINE = /^\[bounded\] end label=".*" outcome=(exited|deadline|killed|cancelled|spawn_error|unproven) code=(\d+) elapsedMs=(\d+)$/;
function boundedWorld(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: (name) => path.join(dir, name) };
}
// Neither helper hand-rolls a deadline: a helper that never exits is a hang, and a hang is
// owned by the file's own budget / the runner's file timeout, not by a shorter per-call cap.
// tools/bounded.js acquires a session-tied restart inhibitor (and prints a third `[bounded] inhibitor`
// line) whenever CTM_SESSION_ID is set. A test must never hold a hold in the LIVE registry, so every
// bounded spawn here runs without the caller's session id.
function envWithoutSession(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.CTM_SESSION_ID;
  return env;
}
function runNode(source, { env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'pipe'], env: envWithoutSession(env) });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('close', (code, signal) => { resolve({ code, signal, stdout, stderr }); });
  });
}
// Spawns the real CLI with a pipe (never a TTY), so bounded's parent-death watchdog really arms.
function runBounded(argv, { env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BOUNDED_CLI, ...argv], { stdio: ['ignore', 'pipe', 'pipe'], env: envWithoutSession(env) });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('close', (code, signal) => {
      resolve({ code, signal, pid: child.pid, stdout, stderr, lines: stderr.split('\n').filter((line) => line !== '') });
    });
  });
}
// A run that spawned has EXACTLY the two bounded lines, in order, in the documented formats.
// The child's own stderr passes through unchanged (a fixture `sh` may print its job notices,
// e.g. "Terminated: 15", when it outlives its children by a scheduling quantum), so only the
// wrapper's `[bounded] ` lines are counted.
function assertBoundedLines(run, { outcome, code }) {
  const lines = run.lines.filter((line) => line.startsWith('[bounded] '));
  assert.equal(lines.length, 2, `exactly two [bounded] stderr lines, got:\n${run.stderr}`);
  assert.match(lines[0], BOUNDED_START_LINE, 'the start line matches the documented format');
  assert.match(lines[1], BOUNDED_END_LINE, 'the end line matches the documented format');
  assert.match(lines[1], new RegExp(`outcome=${outcome} code=${code} elapsedMs=\\d+$`), `the end line reports ${outcome}/${code}`);
  const pgid = BOUNDED_START_LINE.exec(lines[0])[3];
  return { pgid: pgid === 'null' ? null : Number(pgid) };
}
// Proves a pid (negative = process group) is really gone. waitFor's own default hang guard (the
// file's tier budget) is the only deadline here -- no shorter per-call cap.
async function waitForBoundedTargetGone(target, label) {
  await waitFor(() => {
    try { process.kill(target, 0); return false; } catch (error) { return error?.code === 'ESRCH'; }
  }, { intervalMs: 25, label });
}
// A child that traps SIGTERM (recording it) and then writes READY, keeping running: only a SIGKILL
// can end it, so `outcome=killed` is the only way this fixture can finish before its 300 s sleep.
// The handler is registered BEFORE the READY handshake on purpose -- on a loaded host a fresh
// `node -e` can take longer than a short deadline to reach the registration, and a signal delivered
// first would end the fixture by default disposition (a load-dependent flake that reads 124, not 137).
function boundedTermIgnoringChild({ ready, termSeen }) {
  return `const fs=require('node:fs');process.on('SIGTERM',()=>fs.writeFileSync(${JSON.stringify(termSeen)},'1'));fs.writeFileSync(${JSON.stringify(ready)},'1');setInterval(()=>{},1000);`;
}
test('bounded outcomeFor classifies every exit row', () => {
  assert.equal(BOUNDED_MAX_MS, 86_400_000, 'the 24 h ceiling is pinned');
  assert.equal(BOUNDED_MAX_GRACE_MS, 1000, 'the grace ceiling is pinned below TaskStop\'s ≈1.5 s TERM→KILL gap');
  const enoent = Object.assign(new Error('spawn missing ENOENT'), { code: 'ENOENT' });
  const eacces = Object.assign(new Error('spawn denied'), { code: 'EACCES' });
  const rows = [
    [{ error: enoent }, { outcome: 'spawn_error', code: 127 }],
    [{ error: eacces }, { outcome: 'spawn_error', code: 126 }],
    [{ error: new Error('child close was not observed'), code: null, signal: null, lifecycle: 'unproven' }, { outcome: 'unproven', code: 137 }],
    [{ code: 0, signal: null, timedOut: false, terminationReason: null, lifecycle: 'closed' }, { outcome: 'exited', code: 0 }],
    [{ code: 7, signal: null, timedOut: false, terminationReason: null, lifecycle: 'closed' }, { outcome: 'exited', code: 7 }],
    [{ code: null, signal: 'SIGSEGV', timedOut: false, terminationReason: null, lifecycle: 'closed' }, { outcome: 'exited', code: 128 + os.constants.signals.SIGSEGV }],
    [{ code: null, signal: 'SIGTERM', timedOut: true, terminationReason: 'deadline', lifecycle: 'closed' }, { outcome: 'deadline', code: 124 }],
    [{ code: null, signal: 'SIGKILL', timedOut: true, terminationReason: 'deadline', lifecycle: 'closed' }, { outcome: 'killed', code: 137 }],
    [{ code: null, signal: 'SIGKILL', timedOut: false, terminationReason: 'SIGTERM', lifecycle: 'closed' }, { outcome: 'cancelled', code: 143 }],
    [{ code: null, signal: 'SIGINT', timedOut: false, terminationReason: 'SIGINT', lifecycle: 'closed' }, { outcome: 'cancelled', code: 130 }],
  ];
  for (const [result, expected] of rows) {
    assert.deepEqual(outcomeFor(result), expected, `outcomeFor(${JSON.stringify(result.terminationReason ?? result.error?.code ?? result.code)})`);
  }
});
test('bounded parseBoundedArgs rejects invalid, duplicated and ambiguous arguments', () => {
  const bad = [
    ['--deadline-ms', '0', '--', 'true'],
    ['--deadline-ms', '86400001', '--', 'true'],
    ['--deadline-ms', '1.5', '--', 'true'],
    ['--deadline-ms', 'abc', '--', 'true'],
    ['--deadline-ms', '-1', '--', 'true'],
    ['--deadline-ms', '', '--', 'true'],
    ['--deadline-ms'],
    ['--', 'true'],
    ['--deadline-ms', '1000', '--grace-ms', '1001', '--', 'true'],
    ['--deadline-ms', '1000', '--grace-ms', '0', '--', 'true'],
    ['--deadline-ms', '1000', '--grace-ms', 'nope', '--', 'true'],
    ['--deadline-ms', '1000', '--fle', 'x', '--', 'true'],
    ['--deadline-ms', '1000', 'true'],
    ['--deadline-ms', '1000'],
    ['--deadline-ms', '1000', '--'],
    ['--deadline-ms', '1', '--deadline-ms', '2', '--', 'true'],
    ['--grace-ms', '100', '--grace-ms', '200', '--', 'true'],
  ];
  for (const argv of bad) {
    const parsed = parseBoundedArgs(argv);
    assert.equal(typeof parsed.error, 'string', `expected a usage error for ${JSON.stringify(argv)}`);
    assert.equal(parsed.command, undefined, `a rejected argv never yields a command: ${JSON.stringify(argv)}`);
  }
  assert.deepEqual(parseBoundedArgs(['--deadline-ms', '5000', '--', 'echo', 'hi']),
    { deadlineMs: 5000, graceMs: 1000, label: 'echo hi', command: ['echo', 'hi'], inhibit: true }, 'defaults: grace 1000, label = the command');
  assert.deepEqual(parseBoundedArgs(['--deadline-ms=4000', '--grace-ms=250', '--label', 'L', '--', 'sleep', '1']),
    { deadlineMs: 4000, graceMs: 250, label: 'L', command: ['sleep', '1'], inhibit: true }, 'the =value form is accepted');
  assert.equal(parseBoundedArgs(['--deadline-ms', '1000', '--no-inhibit', '--', 'true']).inhibit, false, '--no-inhibit opts out of the restart hold');
  assert.equal(parseBoundedArgs(['--deadline-ms', '1000', '--', 'x'.repeat(200)]).label.length, 80, 'the default label is truncated to 80 chars');
  assert.equal(parseBoundedArgs(['--deadline-ms', '1', '--', 'true']).deadlineMs, 1, 'N=1 is legal');
  assert.equal(parseBoundedArgs(['--deadline-ms', '86400000', '--', 'true']).deadlineMs, BOUNDED_MAX_MS, 'N = the 24 h ceiling is legal');
  assert.equal(parseBoundedArgs(['--deadline-ms', '1000', '--grace-ms', '1000', '--', 'true']).graceMs, BOUNDED_MAX_GRACE_MS, 'G = the grace ceiling is legal');
});
test('bounded CLI exits 2 on bad arguments, writes no [bounded] line and spawns nothing', async (t) => {
  const world = boundedWorld(t, 'bounded-badargs');
  const ran = world.file('ran');
  const command = (marker) => [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(ran)},'1')`];
  const cases = [
    ['--deadline-ms', '0', '--', ...command(ran)],
    ['--deadline-ms', '1.5', '--', ...command(ran)],
    ['--deadline-ms', '1000', '--unknown', 'x', '--', ...command(ran)],
    ['--deadline-ms', '1000'],
    ['--deadline-ms', '1000', '--'],
  ];
  for (const argv of cases) {
    const run = await runBounded(argv);
    assert.equal(run.code, 2, `exit 2 for ${JSON.stringify(argv)}`);
    assert.equal(run.stdout, '', `stdout stays empty for ${JSON.stringify(argv)}`);
    assert.equal(run.stderr.split('\n').some((line) => line.startsWith('[bounded]')), false,
      `no [bounded] line is printed for a usage error: ${JSON.stringify(argv)}`);
    assert.equal(run.stderr.trim().split('\n').length, 2, `one error line plus one usage line for ${JSON.stringify(argv)}`);
    assert.match(run.stderr, /^bounded: .+\nusage: node tools\/bounded\.js --deadline-ms N .+\n$/, 'error line then usage line');
    assert.equal(fs.existsSync(ran), false, `nothing was spawned for ${JSON.stringify(argv)}`);
  }
});
test('bounded returns the child\'s own exit code before its deadline', async () => {
  const run = await runBounded(['--deadline-ms', '60000', '--', process.execPath, '-e', 'process.exit(7)']);
  assert.equal(run.code, 7, 'the child\'s code is the wrapper\'s code');
  assert.equal(run.signal, null);
  assertBoundedLines(run, { outcome: 'exited', code: 7 });
});
test('bounded ends a fixture process group at its deadline and reaps every member', async (t) => {
  const world = boundedWorld(t, 'bounded-deadline');
  const first = world.file('first.pid');
  const second = world.file('second.pid');
  // `sh` forks two sleepers into its own group (bounded spawned it detached), records their pids,
  // then waits: only a deadline-driven group signal can end this fixture.
  const script = 'sleep 300 & echo $! > "$1"; sleep 300 & echo $! > "$2"; wait';
  const run = await runBounded(['--deadline-ms', '5000', '--', 'sh', '-c', script, 'sh', first, second]);
  assert.equal(run.code, 124, 'a SIGTERM-deadline exit is 124');
  const { pgid } = assertBoundedLines(run, { outcome: 'deadline', code: 124 });
  for (const file of [first, second]) {
    assert.equal(fs.existsSync(file), true, `handshake file ${file} is missing: the deadline beat the fixture`);
  }
  for (const file of [first, second]) {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    assert.equal(Number.isSafeInteger(pid) && pid > 1, true, `${file} names a real pid`);
    await waitForBoundedTargetGone(pid, `fixture sleeper ${pid} from ${path.basename(file)}`);
  }
  await waitForBoundedTargetGone(pgid, `fixture leader ${pgid}`);
  await waitForBoundedTargetGone(-pgid, `fixture process group ${pgid}`);
});
test('bounded escalates to SIGKILL for a TERM-ignoring child and leaves no group behind', async (t) => {
  const world = boundedWorld(t, 'bounded-sigkill');
  const ready = world.file('ready');
  const termSeen = world.file('term-seen');
  const run = await runBounded(['--deadline-ms', '5000', '--grace-ms', '200', '--', process.execPath, '-e', boundedTermIgnoringChild({ ready, termSeen })]);
  assert.equal(run.code, 137, '128 + SIGKILL');
  const { pgid } = assertBoundedLines(run, { outcome: 'killed', code: 137 });
  assert.equal(fs.existsSync(termSeen), true, 'the child really received the SIGTERM before the SIGKILL');
  await waitForBoundedTargetGone(pgid, `TERM-ignoring child ${pgid}`);
  await waitForBoundedTargetGone(-pgid, `TERM-ignoring child group ${pgid}`);
});
test('bounded kills its child group when its own parent dies', async (t) => {
  const world = boundedWorld(t, 'bounded-parent-death');
  const log = world.file('bounded.log');
  const ready = world.file('ready');
  const termSeen = world.file('term-seen');
  const childSource = boundedTermIgnoringChild({ ready, termSeen });
  // The intermediate stands in for the agent's background shell: it spawns bounded, reports the
  // bounded pid, and then just stays alive. Killing it is what a lost tool-call wrapper looks like.
  const intermediateSource = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const fd = fs.openSync(${JSON.stringify(log)}, 'w');
const child = spawn(process.execPath, [${JSON.stringify(BOUNDED_CLI)}, '--deadline-ms', '300000', '--grace-ms', '200', '--', process.execPath, '-e', ${JSON.stringify(childSource)}], { stdio: ['ignore', fd, fd] });
process.stdout.write('BOUNDED_PID ' + child.pid + '\\n');
setInterval(() => {}, 1000);
`;
  const intermediate = spawn(process.execPath, ['-e', intermediateSource], {
    stdio: ['ignore', 'pipe', 'pipe'], env: envWithoutSession({ CTM_TEST_PARENT_WATCHDOG_MS: '100' }),
  });
  t.after(() => { try { process.kill(intermediate.pid, 'SIGKILL'); } catch { /* expected: already dead */ } });
  let out = '';
  intermediate.stdout.on('data', (chunk) => { out += String(chunk); });
  await waitFor(() => /BOUNDED_PID \d+/.test(out), { label: 'the intermediate reported bounded\'s pid' });
  const boundedPid = Number(/BOUNDED_PID (\d+)/.exec(out)[1]);
  await waitFor(() => fs.existsSync(ready), { label: 'the grandchild wrote its READY handshake' });
  process.kill(intermediate.pid, 'SIGKILL');
  await waitFor(() => {
    try { return /\[bounded\] end /.test(fs.readFileSync(log, 'utf8')); } catch { return false; }
  }, { intervalMs: 50, label: 'bounded wrote its end line after its parent died' });
  const text = fs.readFileSync(log, 'utf8');
  const lines = text.split('\n').filter((line) => line !== '');
  assert.equal(lines.length, 2, `exactly the two bounded lines:\n${text}`);
  assert.match(lines[0], BOUNDED_START_LINE, 'the start line survives into the log');
  assert.match(lines[1], /^\[bounded\] end .* outcome=cancelled code=143 elapsedMs=\d+$/, 'a dead parent is a forwarded SIGTERM, not a deadline');
  assert.equal(fs.existsSync(termSeen), true, 'the forwarded SIGTERM reached the grandchild group');
  const pgid = Number(/pgid=(\d+)/.exec(text)[1]);
  await waitForBoundedTargetGone(boundedPid, `bounded ${boundedPid}`);
  await waitForBoundedTargetGone(pgid, `grandchild ${pgid}`);
  await waitForBoundedTargetGone(-pgid, `grandchild process group ${pgid}`);
});
test('bounded parent watchdog calls onParentGone once instead of exiting', async () => {
  const source = `
const { installParentDeathWatchdog } = require(${JSON.stringify(PARENT_WATCHDOG_MODULE)});
const realExit = process.exit.bind(process);
Object.defineProperty(process, 'ppid', { configurable: true, get: () => 1 });
process.exit = (code) => { process.stdout.write('EXITCALLED ' + code + '\\n'); };
let calls = 0;
installParentDeathWatchdog({ label: 'bounded-unit', unref: false, onParentGone: (info) => { calls += 1; process.stdout.write('GONE ' + JSON.stringify(info) + '\\n'); } });
setTimeout(() => { process.stdout.write('CALLS ' + calls + '\\n'); realExit(0); }, 400);
`;
  const run = await runNode(source, { env: { CTM_TEST_PARENT_WATCHDOG_MS: '50' } });
  assert.equal(run.code, 0, 'the callback path does not end the process itself');
  assert.match(run.stdout, /^GONE \{"initialPpid":1,"ppid":1\}$/m, 'the callback receives the ppid pair');
  assert.match(run.stdout, /^CALLS 1$/m, 'the callback is called exactly once');
  assert.doesNotMatch(run.stdout, /EXITCALLED/, 'process.exit is not called when onParentGone is supplied');

  // Backward compatibility: with no callback the helper keeps its original exit-75 behaviour.
  const legacy = await runNode(`
const { installParentDeathWatchdog } = require(${JSON.stringify(PARENT_WATCHDOG_MODULE)});
Object.defineProperty(process, 'ppid', { configurable: true, get: () => 1 });
installParentDeathWatchdog({ label: 'legacy-runner', unref: false });
setInterval(() => {}, 1000);
`, { env: { CTM_TEST_PARENT_WATCHDOG_MS: '50' } });
  assert.equal(legacy.code, 75, 'the unchanged path still exits 75');
});
test('bounded carries a signal sent to the wrapper itself into the child group', async (t) => {
  const world = boundedWorld(t, 'bounded-taskstop');
  const ready = world.file('ready');
  const termSeen = world.file('term-seen');

  // 1. TERM-ignoring child: the wrapper must escalate to SIGKILL after G and still report `cancelled`.
  const child = spawn(process.execPath, [BOUNDED_CLI, '--deadline-ms', '300000', '--grace-ms', '200', '--', process.execPath, '-e', boundedTermIgnoringChild({ ready, termSeen })], { stdio: ['ignore', 'pipe', 'pipe'], env: envWithoutSession() });
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* expected: already gone */ } });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  await waitFor(() => fs.existsSync(ready), { label: 'the child wrote its READY handshake' });
  process.kill(child.pid, 'SIGTERM'); // TaskStop addresses the wrapper (the group leader's member), not the group
  const ended = await closed;
  assert.equal(ended.code, 143, '128 + SIGTERM');
  const { pgid } = assertBoundedLines({ ...ended, stderr, lines: stderr.split('\n').filter((line) => line !== '') }, { outcome: 'cancelled', code: 143 });
  assert.equal(fs.existsSync(termSeen), true, 'the SIGTERM was forwarded to the child group');
  await waitForBoundedTargetGone(pgid, `cancelled child ${pgid}`);
  await waitForBoundedTargetGone(-pgid, `cancelled child group ${pgid}`);

  // 2. A well-behaved child: it exits on the forwarded SIGTERM, so the escalation has nothing left
  //    to kill and the wrapper still reports the cancellation it carried (128 + SIGTERM), never the
  //    child's own exit code. Proof that no SIGKILL was needed is the child's own SIGTERM handler
  //    having run to completion (a SIGKILLed process never runs one).
  const graceful = world.file('graceful');
  const gracefulReady = world.file('graceful-ready');
  const replySource = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(gracefulReady)},'1');process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(graceful)},'1');process.exit(0);});setInterval(()=>{},1000);`;
  const wellBehaved = spawn(process.execPath, [BOUNDED_CLI, '--deadline-ms', '300000', '--grace-ms', '1000', '--', process.execPath, '-e', replySource], { stdio: ['ignore', 'pipe', 'pipe'], env: envWithoutSession() });
  t.after(() => { try { process.kill(wellBehaved.pid, 'SIGKILL'); } catch { /* expected: already gone */ } });
  let replyStderr = '';
  wellBehaved.stderr.on('data', (chunk) => { replyStderr += String(chunk); });
  const replyClosed = new Promise((resolve) => wellBehaved.once('close', (code, signal) => resolve({ code, signal })));
  await waitFor(() => fs.existsSync(gracefulReady), { label: 'the well-behaved child wrote its READY handshake' });
  process.kill(wellBehaved.pid, 'SIGTERM');
  const replyEnded = await replyClosed;
  assert.equal(replyEnded.code, 143, 'the wrapper reports the cancellation, not the child\'s own code');
  const reply = assertBoundedLines({ ...replyEnded, stderr: replyStderr, lines: replyStderr.split('\n').filter((line) => line !== '') }, { outcome: 'cancelled', code: 143 });
  assert.equal(fs.existsSync(graceful), true, 'the child ran its own SIGTERM handler to completion');
  await waitForBoundedTargetGone(reply.pgid, `well-behaved child ${reply.pgid}`);
  await waitForBoundedTargetGone(-reply.pgid, `well-behaved child group ${reply.pgid}`);
});
test('bounded reports a failed spawn as 127 with pgid=null', async () => {
  const run = await runBounded(['--deadline-ms', '60000', '--', '/nonexistent/definitely-missing']);
  assert.equal(run.code, 127, 'ENOENT is 127');
  const { pgid } = assertBoundedLines(run, { outcome: 'spawn_error', code: 127 });
  assert.equal(pgid, null, 'a spawn that never produced a process reports no group');
});
test('nested skip observations roundtrip actual native reasons, empty reasons and TODO through the retained receipt', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-native-nested-skips-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'world'); fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  const file = 'tests-integration/native-nested.test.js';
  const bodies = path.join(base, 'executed-bodies');
  writeFixture(root, file, `
    const { test, describe } = require('node:test');
    const fs = require('node:fs');
    const count = value => fs.appendFileSync(${JSON.stringify(bodies)}, value + '\\n');
    describe('native outer suite', () => {
      test('native skip with reason', { skip: 'native host absent' }, () => count('forbidden reason skip'));
      test('native empty skip', { skip: true }, () => count('forbidden empty skip'));
      describe('native inner suite', () => {
        test('native TODO label', { todo: 'native pending work' }, () => {});
        test('native executed control', () => count('executed control'));
      });
    });
  `);
  const launched = [];
  const receipt = await runProjectTestFiles({ project: 'root', projectRoot: root, repoRoot: path.resolve(__dirname, '..'),
    files: [file], concurrency: 1, attempts: 1, noCache: true, quiet: true, mode: 'development', lane: 'integration',
    runRoot: path.join(base, 'run'), resultPath: path.join(base, 'result.json'), timingsPath: path.join(base, 'timings.json'),
    flakyLedgerPath: path.join(base, 'flakes.jsonl'), streaksPath: path.join(base, 'streaks.json'), quarantinePath: path.join(base, 'quarantine.json'),
    baseEnv: inheritedProducerEnv(), spawnImpl(command, args, options) {
      const child = spawn(command, args, options); launched.push({ child, command, args: [...args], reservation: Boolean(options.env.CTM_TEST_SLOT_RESERVATION) }); return child;
    },
  });
  const row = receipt.result.tests[0];
  const attempt = row.attempts[0];
  const raw = fs.readFileSync(attempt.outputPath);
  const native = raw.toString('utf8');
  const expected = [
    { id: 'native skip with reason', name: 'native skip with reason', reason: 'native host absent', kind: 'SKIP' },
    { id: 'native empty skip', name: 'native empty skip', reason: '', kind: 'SKIP' },
    { id: 'native TODO label', name: 'native TODO label', reason: 'native pending work', kind: 'TODO' },
  ];
  assert.equal(launched.length, 1);
  assert.equal(launched[0].command, process.execPath);
  assert.ok(launched[0].args.includes('--test-reporter=tap'));
  assert.equal(launched[0].args.includes('--test-force-exit'), false);
  assert.equal(launched[0].reservation, true);
  assert.deepEqual(launched.map(({ child }) => ({ exitCode: child.exitCode, signal: child.signalCode })), [{ exitCode: 0, signal: null }]);
  assert.equal(attempt.exitCode, 0);
  assert.equal(attempt.signal, null);
  assert.equal(attempt.terminalSummaryComplete, true);
  assert.equal(attempt.outputTruncated, false);
  assert.equal(attempt.cleanup.ok, true);
  assert.equal(attempt.cleanup.terminal, true);
  assert.equal(attempt.outputBytes, raw.length);
  assert.equal(attempt.outputDigest, crypto.createHash('sha256').update(raw).digest('hex'));
  assert.match(native, /^TAP version 13$/m);
  assert.match(native, /^ {4}ok \d+ - native skip with reason # SKIP native host absent$/m);
  assert.match(native, /^ {4}ok \d+ - native empty skip # SKIP$/m);
  assert.match(native, /^ {8}ok \d+ - native TODO label # TODO native pending work$/m);
  assert.match(native, /^1\.\.1$/m);
  for (const [field, value] of Object.entries({ tests: 4, suites: 2, pass: 1, fail: 0, cancelled: 0, skipped: 2, todo: 1 })) assert.match(native, new RegExp(`^# ${field} ${value}$`, 'm'));
  assert.deepEqual(parseTapRecords(native).map(record => record.name), ['native outer suite']);
  assert.equal(fs.readFileSync(bodies, 'utf8'), 'executed control\n');
  assert.equal(receipt.exitCode, 0);
  assert.equal(row.verdict, 'PASS');
  assert.equal(receipt.result.cachedCount, 0);
  assert.deepEqual(attempt.skips, expected);
  assert.deepEqual(row.skips, expected);
  assert.deepEqual(receipt.result.skips, expected.map(skip => ({ file, ...skip })));
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt.result.resultPath, 'utf8')).skips, receipt.result.skips);
});
test('nested skip observations from an actual two-member bundle remain associated with their native member file', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-native-bundle-skips-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'world'); fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  const files = ['tests-integration/member-a.test.js', 'tests-integration/member-b.test.js'];
  files.forEach((file, i) => writeFixture(root, file, `
    const { test, describe } = require('node:test');
    describe('actual member suite ${i}', () => {
      test('actual member skip ${i}', { ${i ? "todo: 'member b pending'" : "skip: 'member a host absent'"} }, () => {});
      test('actual member pass ${i}', () => {});
    });
  `));
  let spawned = 0;
  const receipt = await runProjectTestFiles({ project: 'root', projectRoot: root, repoRoot: path.resolve(__dirname, '..'),
    files: [{ bundle: { id: 'native-nested-skips', files } }], concurrency: 1, attempts: 1, noCache: true, quiet: true, mode: 'development', lane: 'integration',
    runRoot: path.join(base, 'run'), resultPath: path.join(base, 'result.json'), timingsPath: path.join(base, 'timings.json'),
    flakyLedgerPath: path.join(base, 'flakes.jsonl'), streaksPath: path.join(base, 'streaks.json'), quarantinePath: path.join(base, 'quarantine.json'),
    baseEnv: inheritedProducerEnv(), spawnImpl(...args) { spawned += 1; return spawn(...args); },
  });
  assert.equal(spawned, 1, 'the two actual members share one canonical native bundle without retries');
  assert.equal(receipt.exitCode, 0);
  assert.deepEqual(receipt.result.tests.map(row => row.file), files);
  const nativePath = receipt.result.tests[0].attempts[0].outputPath;
  const nativeBytes = fs.readFileSync(nativePath);
  const native = nativeBytes.toString('utf8');
  assert.deepEqual(parseTapRecords(native).map(record => record.name), files);
  assert.match(native, /^ {8}ok \d+ - actual member skip 0 # SKIP member a host absent$/m);
  assert.match(native, /^ {8}ok \d+ - actual member skip 1 # TODO member b pending$/m);
  const expectedAll = [];
  for (const [i, row] of receipt.result.tests.entries()) {
    const attempt = row.attempts[0];
    const expected = [{ id: `actual member skip ${i}`, name: `actual member skip ${i}`, reason: i ? 'member b pending' : 'member a host absent', kind: i ? 'TODO' : 'SKIP' }];
    assert.equal(row.verdict, 'PASS');
    assert.equal(row.attempts.length, 1);
    assert.equal(attempt.exitCode, 0);
    assert.equal(attempt.signal, null);
    assert.equal(attempt.cleanup.ok, true);
    assert.equal(attempt.cleanup.terminal, true);
    assert.equal(attempt.bundleMemberOutputComplete, true);
    assert.equal(attempt.terminalSummaryComplete, true);
    assert.equal(attempt.outputTruncated, false);
    assert.equal(attempt.outputPath, nativePath);
    assert.equal(attempt.outputDigest, crypto.createHash('sha256').update(nativeBytes).digest('hex'));
    assert.equal(attempt.records.length, 1, 'the member remains one logical verdict record');
    assert.equal(attempt.records[0].name, files[i]);
    assert.match(attempt.stdout, new RegExp(`actual member skip ${i} # ${i ? 'TODO member b pending' : 'SKIP member a host absent'}`));
    assert.equal(attempt.stdout.includes(`actual member skip ${1 - i}`), false, 'existing segment boundaries separate the two native observations');
    assert.deepEqual(attempt.skips, expected);
    assert.deepEqual(row.skips, expected);
    expectedAll.push(...expected.map(skip => ({ file: files[i], ...skip })));
  }
  assert.deepEqual(receipt.result.skips, expectedAll);
  assert.equal(receipt.result.cachedCount, 0);
  assert.deepEqual(receipt.result.flaky, []);
});
test('nested skip observations survive an actual native PASS to owned CACHED roundtrip with zero second body executions', async (t) => {
  const world = publicationWorld(t, 'nested-cache-history', false);
  const bodies = path.join(world.base, 'native-body-count');
  fs.writeFileSync(world.file, `
    const { test, describe } = require('node:test');
    describe('actual cache source suite', () => {
      test('actual historical skip', { skip: true }, () => require('node:fs').appendFileSync(${JSON.stringify(bodies)}, 'forbidden skip\\n'));
      test('actual cache body', () => require('node:fs').appendFileSync(${JSON.stringify(bodies)}, 'executed\\n'));
    });
  `);
  const cacheDir = path.join(world.base, 'private-cache');
  let spawned = 0;
  const launcher = new TestProcessLauncher({ scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
    spawnImpl(...args) { spawned += 1; return spawn(...args); },
    resultCache: { lookup: (digest, options) => resultCacheLib.lookup(digest, { ...options, dir: cacheDir }),
      record: (digest, row) => resultCacheLib.record(digest, row, { dir: cacheDir }) },
  });
  const first = await launcher.runSuite(world.options);
  const nativeRow = first.tests[0];
  const nativeAttempt = nativeRow.attempts[0];
  const sourceBytes = fs.readFileSync(first.resultPath);
  const raw = fs.readFileSync(nativeAttempt.outputPath);
  const known = [{ id: 'actual historical skip', name: 'actual historical skip', reason: '', kind: 'SKIP' }];
  assert.equal(nativeRow.verdict, 'PASS');
  assert.equal(nativeAttempt.exitCode, 0);
  assert.equal(nativeAttempt.signal, null);
  assert.equal(nativeAttempt.terminalSummaryComplete, true);
  assert.equal(nativeAttempt.cleanup.ok, true);
  assert.equal(nativeAttempt.cleanup.terminal, true);
  assert.match(raw.toString('utf8'), /^ {4}ok \d+ - actual historical skip # SKIP$/m);
  assert.equal(spawned, 1);
  assert.equal(fs.readFileSync(bodies, 'utf8'), 'executed\n');
  assert.deepEqual(nativeRow.skips, known, 'the actual first source already records the known native observation');
  const second = await launcher.runSuite({ ...world.options, runRoot: path.join(world.base, 'consumer-run'), resultPath: path.join(world.base, 'consumer-result.json') });
  const cached = second.tests[0];
  assert.equal(spawned, 1, 'the second run spawns no additional native child');
  assert.equal(fs.readFileSync(bodies, 'utf8'), 'executed\n', 'the cached run executes zero additional bodies');
  assert.equal(second.cachedCount, 1);
  assert.equal(cached.verdict, 'CACHED');
  assert.equal(cached.attempts[0].attempt, 0);
  assert.equal(cached.attempts[0].verdict, 'CACHED');
  assert.deepEqual(cached.attempts[0].records, []);
  assert.equal(cached.attempts[0].outputBytes, 0);
  const snapshotBytes = fs.readFileSync(cached.source);
  const snapshot = JSON.parse(snapshotBytes);
  assert.deepEqual(snapshot.tests[0].skips, known);
  assert.equal(snapshot.cacheEvidence.sourceReceiptPath, first.resultPath);
  assert.equal(snapshot.cacheEvidence.sourceReceiptDigest, crypto.createHash('sha256').update(sourceBytes).digest('hex'));
  assert.equal(snapshot.cacheEvidence.consumerReceiptPath, second.resultPath);
  const copiedRawPath = snapshot.tests[0].attempts[0].outputPath;
  assert.deepEqual(fs.readFileSync(copiedRawPath), raw);
  assert.deepEqual(cached.skips, known);
  assert.deepEqual(cached.attempts[0].skips, known);
  assert.deepEqual(second.skips, known.map(skip => ({ file: nativeRow.file, ...skip })));
  cached.skips[0].reason = 'caller changed historical observation';
  cached.attempts[0].skips[0].name = 'caller changed cached attempt';
  assert.deepEqual(nativeRow.skips, known);
  assert.deepEqual(fs.readFileSync(first.resultPath), sourceBytes);
  assert.deepEqual(fs.readFileSync(cached.source), snapshotBytes);
  assert.deepEqual(fs.readFileSync(nativeAttempt.outputPath), raw);
  assert.deepEqual(fs.readFileSync(copiedRawPath), raw);
  const { validateCachedResultEvidence } = require('../tools/test-result-schema');
  assert.deepEqual(validateCachedResultEvidence(second, { receiptPath: second.resultPath }), { ok: true, errors: [] });
});
