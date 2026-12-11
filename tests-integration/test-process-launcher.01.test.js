'use strict';
// @test-inputs: ../packages/ctm/tests-integration/browser-use-adapter.chromium.test.js ../packages/ctm/tests-integration/browser-auth-handoff.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter, getEventListeners } = require('node:events');
const { execFile, spawn } = require('node:child_process');
const { TestProcessLauncher, ChildProcessRegistry, spawnDetachedWithSignalForwarding, parseTapRecords, classifyAttempt } = require('../tools/test-process-launcher');
const { TestResourceScheduler } = require('../tools/test-resource-scheduler');
const { runProjectTestFiles, shadowCompareAttemptVerdict } = require('../tools/test-runner-adapter');
const quarantineLib = require('../tools/quarantine-lib');
const { waitFor, hangGuardMsFor } = require('../tools/wait-for');
// Writer-integrity controls. The actual launcher, fixture, spool and JSON
// registry are exercised. Only native workload handles are modelled: NaN pids
// make all signal/identity guards refuse OS operations for these emitters.
function registryWriterWorld(t, { injected = false, automatic = false, firstFailure = false, invalidBundle = false } = {}) {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-registry-writer-'));
  fs.mkdirSync(path.join(world, 'tests'));
  for (const file of ['a.test.js', 'b.test.js']) fs.writeFileSync(path.join(world, 'tests', file), '// modelled workload, never executed\n');
  const controls = [], writes = [], jobs = [];
  const fsImpl = Object.create(fs);
  fsImpl.renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (path.basename(to) === 'children.json') writes.push({ path: to, snapshot: JSON.parse(fs.readFileSync(to, 'utf8')) });
  };
  const registry = injected ? new ChildProcessRegistry({ registryPath: path.join(world, 'injected.json') }) : undefined;
  const seen = new Map();
  const launcher = new TestProcessLauncher({
    scheduler: new TestResourceScheduler({ maxConcurrent: 2 }),
    ...(registry ? { registry } : {}), fsImpl,
    sampleIdleCoresImpl: async () => 8, loadavgImpl: () => [0, 0, 0],
    execFileImpl(_file, _args, _options, callback) { queueMicrotask(() => callback(null, 'PID PPID PGID TIME COMMAND\n')); return { on() {} }; },
    resultCache: null,
    spawnImpl(_file, args, options) {
      const child = new EventEmitter();
      Object.assign(child, { pid: Number.NaN, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter() });
      child.kill = () => assert.fail('a modelled registry workload must never be signalled');
      const file = args.at(-1), label = path.basename(file);
      const count = (seen.get(label) || 0) + 1; seen.set(label, count);
      const bundle = file.startsWith(options.env.CTM_TEST_TMP_ROOT + path.sep);
      let closed = false;
      const control = { child, label, bundle, close(code = 0) {
        if (closed) return;
        closed = true;
        const tap = invalidBundle && bundle ? 'TAP version 13\n' : `TAP version 13\n${code ? 'not ok' : 'ok'} 1 - modelled workload\n1..1\n# tests 1\n# suites 0\n# pass ${code ? 0 : 1}\n# fail ${code ? 1 : 0}\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 0\n`;
        child.stdout.emit('data', Buffer.from(tap)); child.exitCode = code;
        child.emit('exit', code, null); child.emit('close', code, null);
      } };
      controls.push(control);
      if (automatic) queueMicrotask(() => control.close((invalidBundle && bundle) || (firstFailure && label === 'a.test.js' && count === 1) ? 1 : 0));
      return child;
    },
  });
  const start = ({ runName = 'run', files = ['tests/a.test.js', 'tests/b.test.js'] } = {}) => {
    const runRoot = path.join(world, runName);
    const options = { project: 'root', rootDir: world, runRoot, lane: 'registry-writer',
      files, baseEnv: { PATH: process.env.PATH }, fileTimeoutMs: 300000, processTimeoutMs: 0 };
    const pending = launcher.runSuite(options);
    // Observe rejection immediately; cleanup still joins the original job.
    pending.catch(() => { /* the test or joined teardown observes the outcome */ });
    jobs.push(pending);
    return { pending, runRoot, registryPath: path.join(runRoot, 'children.json') };
  };
  t.after(async () => {
    // No native workload exists here. Close every handed-off emitter and join
    // all suite continuations before deleting only this private fixture world.
    for (const control of controls) control.close();
    await Promise.allSettled(jobs);
    fs.rmSync(world, { recursive: true, force: true });
  });
  return { world, registry, launcher, controls, writes, start };
}
function inheritedProducerEnv() {
  return { PATH: process.env.PATH, ...Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => key.startsWith('CTM_TEST_BROKER_') || key === 'CTM_TEST_SLOT_RESERVATION')) };
}
// ---------------------------------------------------------------------------
// Confirmed launcher defect: the post-test-stall / timeout path asks
// the child for a diagnostic report with `safeKillTree(child, 'SIGUSR2')` --
// `process.kill(-pid, ...)`, a NEGATIVE pid, i.e. the WHOLE POSIX process group.
// Node's `--report-on-signal` is per PROCESS (whichever process RECEIVES the signal
// writes the report), so a group broadcast both makes every Node process in the
// group write one and delivers SIGUSR2 to every NON-Node descendant, whose default
// disposition is termination -- the recorded incident: at 150 s the outer
// diagnostic's group SIGUSR2 killed the fixture's Bash/time descendants and the
// fourth control never ran. Group TERM/KILL is the ORDINARY teardown and stays a
// group signal; only the diagnostic notification has to be addressed per process,
// and only to the PROCESSES THAT CAN ANSWER IT: the launcher's own child (the
// `node --test` parent) and its DIRECT Node children (the per-file processes
// `node --test` spawns, which inherit NODE_OPTIONS and are where a stall actually
// lives). A non-Node process must never receive it, and neither must a deeper
// descendant: a Node grandchild spawned with a scrubbed environment has no report
// handler armed either, so SIGUSR2 would kill it instead of diagnosing it.
//
// This case is a REAL native run: real `node --test` child, real fixture file, real
// /bin/bash helper inside the SAME process group -- never a fake child, a patched
// process.kill or a synthetic TAP receipt. Its two real `node:test` tests are (1)
// wait for an explicit READY from the fixture's own non-detached /bin/bash helper
// and then complete -- that TAP record arms the outer post-test-stall grace -- and
// (2) never resolve, so the file itself never completes. The helper holds its stdin
// open (the fixture owns the write end, so no natural-exit race), traps SIGUSR2
// before publishing READY to append a fixed marker, and publishes its own pid and
// process-group id, so "no non-Node descendant was signalled" is a statement about
// the group the launcher broadcasts to, not an accident of where the helper lived.
//
// RED against the group broadcast; GREEN once the notification is addressed to the
// launcher's own child and its direct Node children, and to nothing else.
// ---------------------------------------------------------------------------
function diagnosticNotificationHelperScript() {
  return [
    '#!/bin/bash',
    "# $1 = this helper's pid file, $2 = READY marker, $3 = SIGUSR2-reached marker,",
    "# $4 = this helper's own process-group id",
    '# The trap is installed BEFORE READY is published, so no notification can be',
    '# delivered before it exists, and the trap APPENDS and RETURNS to the wait loop',
    '# below, so the proof survives the ordinary group TERM that later retires it.',
    "trap 'printf \"SIGUSR2-REACHED\\n\" >> \"$3\"' SIGUSR2",
    'printf \'%s\\n\' "$$" > "$1"',
    '# Published through the same `ps -o <key>= -p <pid>` form the launcher itself',
    '# uses (tools/test-process-launcher.js\'s process-group samplers).',
    'printf \'%s\\n\' "$(ps -o pgid= -p "$$" | tr -d "[:space:]")" > "$4"',
    ': > "$2"',
    "printf 'READY\\n'",
    '# The fixture holds the write end of this helper\'s stdin open, so the read below',
    '# blocks for as long as its owner lives. A read interrupted by the trapped',
    '# SIGUSR2 reports 128+signum and RESUMES the wait; any other status is a genuine',
    '# EOF (the owner closed the pipe) and exits this helper cleanly, so the helper\'s',
    '# lifetime stays owned by the process that holds its stdin.',
    'while :; do',
    '  IFS= read -r line',
    '  status=$?',
    '  if [ "${status:-1}" -gt 128 ]; then continue; fi',
    '  break',
    'done',
    '',
  ].join('\n');
}
function diagnosticNotificationFixtureSource({ scriptPath, helperPidFile, helperReadyFile, diagnosticReachedFile, helperGroupFile }) {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const test = require('node:test');",
    "const { spawn } = require('node:child_process');",
    '',
    `const scriptPath = ${JSON.stringify(scriptPath)};`,
    `const helperPidFile = ${JSON.stringify(helperPidFile)};`,
    `const helperReadyFile = ${JSON.stringify(helperReadyFile)};`,
    `const diagnosticReachedFile = ${JSON.stringify(diagnosticReachedFile)};`,
    `const helperGroupFile = ${JSON.stringify(helperGroupFile)};`,
    '',
    '// NON-detached (the spawn default): the helper joins THIS process\'s process',
    '// group, which is the launcher-owned group, so the launcher\'s ordinary group',
    "// TERM/KILL teardown really reaches it -- exactly like a real fixture helper.",
    "const helper = spawn('/bin/bash', [scriptPath, helperPidFile, helperReadyFile, diagnosticReachedFile, helperGroupFile], { stdio: ['pipe', 'pipe', 'inherit'] });",
    "let helperText = '';",
    "test('the helper publishes READY before the outer stall grace is armed', async () => {",
    '  await new Promise((resolve, reject) => {',
    "    helper.once('error', reject);",
    "    helper.stdout.on('data', (chunk) => {",
    '      helperText += String(chunk);',
    "      if (helperText.includes('READY')) resolve();",
    '    });',
    '  });',
    '});',
    '',
    "test('this test stays pending, so the file itself never completes', () => new Promise(() => {}));",
    '',
  ].join('\n');
}
// Read-only liveness probe: ESRCH is the only thing this case accepts as
// retirement (an unreadable state stays "not proven", never "dead"). The fixture
// never sends a signal of its own -- the launcher owns every signal here.
function diagnosticProcessRetired(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); } catch (error) { return error?.code === 'ESRCH'; }
  return false;
}
// ---------------------------------------------------------------------------
// The exit-hang signature -- every record `ok`, then
// the test-file child stalls AFTER its root hooks (here: a busy loop in a
// process.on('exit') listener), so no plan line ever prints. Past process.exit()
// the child cannot write a SIGUSR2 report (and --trace-exit would not print either:
// it fires only after the exit listeners return), so on darwin the launcher asks
// `sample` for a native stack of that direct Node child and records what landed in
// diagnosticReports.
//
// Real macOS sampling is best-effort. Inject only the sampler to test dispatch,
// target identity and diagnostic retention deterministically. The stalled Node
// child, process-tree reads and termination remain real.
// ---------------------------------------------------------------------------
const SAMPLE_PLACEHOLDER = 'injected-sampler-placeholder: not a real OS sample\n';
const EXIT_STALL_FIXTURE = [
  "'use strict';",
  "const test = require('node:test');",
  "test('passes, then the process blocks in its exit listener', () => {});",
  '// The exit-hang shape: the record above prints, then teardown never finishes.',
  "process.on('exit', () => { for (;;) { /* busy: never returns */ } });",
  '',
].join('\n');
// The execFileImpl seam for the two cases below. ONLY `/usr/bin/sample` is served
// here; every other command (`ps`, the CPU probes) goes to the real execFile, so the
// process facts these cases read stay real host reads. `writeSample: false` is the
// fault control: the call still happens and answers promptly, the way a failing
// /usr/bin/sample does, and leaves no file behind.
function makeSamplerSeam({ writeSample }) {
  const calls = [];
  const impl = (command, args, options, callback) => {
    if (command !== '/usr/bin/sample') return execFile(command, args, options, callback);
    const argv = [...args];
    const fileIndex = argv.indexOf('-file');
    const samplePath = fileIndex >= 0 ? argv[fileIndex + 1] : null;
    const pid = Number(argv[0]);
    const call = {
      command, argv, samplePath, pid,
      // A read-only probe taken AT THE CALL: the sampled target has to be a live
      // process, not a pid the fixture remembered.
      live: (() => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } })(),
      wrote: false,
      writeError: null,
    };
    calls.push(call);
    if (writeSample) {
      try { fs.writeFileSync(samplePath, SAMPLE_PLACEHOLDER); call.wrote = true; }
      catch (error) { call.writeError = String(error?.message || error); }
      setImmediate(() => callback(null, SAMPLE_PLACEHOLDER));
    } else {
      setImmediate(() => callback(Object.assign(new Error('injected sampler produced no sample'), { code: 1 }), '', ''));
    }
    // A real execFile resolves to a ChildProcess; the launcher only ever uses
    // `.on('error')`, so the seam returns that same minimal surface.
    return { on() { /* the injected sampler answers through its callback */ } };
  };
  impl.calls = calls;
  return impl;
}
// ONE real run of the exit-hang world under `base` (the caller owns that world's
// cleanup), plus the two facts the cases below assert on: the launcher's own child
// pid, and the stalled test-file child read out of the REAL kill-time process tree.
async function runExitStall(base, sampleImpl) {
  const root = path.join(base, 'world');
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  fs.mkdirSync(path.join(base, 'run'));
  const rel = 'tests-integration/exit-listener-stall.test.js';
  writeFixture(root, rel, EXIT_STALL_FIXTURE);
  const launched = { children: [] };
  const observingSpawn = (command, args, options) => {
    const child = spawn(command, args, options);
    launched.children.push(child);
    return child;
  };
  const receipt = await runProjectTestFiles({
    project: 'root',
    projectRoot: root,
    repoRoot: root,
    files: [rel],
    concurrency: 1,
    mode: 'development',
    lane: 'integration',
    runRoot: path.join(base, 'run'),
    resultPath: path.join(base, 'result.json'),
    timingsPath: path.join(base, 'timings.json'),
    streaksPath: path.join(base, 'quarantine-streaks.json'),
    flakyLedgerPath: path.join(base, 'flake-events.jsonl'),
    quarantinePath: path.join(base, 'quarantine.json'),
    attempts: 1,
    noCache: true,
    quiet: true,
    baseEnv: inheritedProducerEnv(),
    tree: 'a'.repeat(40),
    artifactDigest: 'b'.repeat(64),
    // one-sided: the fixture child never emits again once its exit listener spins
    postTestStallGraceMs: 100, /* timing-keep: one-sided; the fixture's exit listener spins for (;;) and never returns */
    // The instrument under test: wait for the kill-time `ps` and the `sample` to exit, not
    // for the production 6 s / 5 s bounds, which a loaded host can outrun.
    nativeSampleWaitMs: 0,
    nativeSampleTimeoutMs: 0,
    spawnImpl: observingSpawn,
    // The ONE seam these cases inject: the launcher's `/usr/bin/sample` call. Every
    // other execFile (the `ps` kill tree, the CPU probes) stays real.
    execFileImpl: sampleImpl,
  });
  const row = receipt.result.tests.find((testRow) => testRow.file === rel);
  assert.ok(row, `the suite must report the fixture file (${rel})`);
  const attempt = row.attempts[0];
  assert.equal(launched.children.length, 1, 'one `node --test` child for a one-file suite');
  const childPid = launched.children[0].pid;
  const killTree = Array.isArray(attempt.processTreeAtKill) ? attempt.processTreeAtKill : [];
  const testFileChild = killTree.find((treeRow) => treeRow && treeRow.ppid === childPid
    && path.basename(String(treeRow.command || '').trim().split(/\s+/)[0] || '') === 'node');
  return { root, attempt, childPid, testFileChild };
}
function writeFixture(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
test('TERM-resistant child is escalated only after its explicit TERM acknowledgement', { timeout: 300_000 }, async () => {
  const jobs = [];
  const timers = { setTimeout(fn, ms) { const job = { fn, ms, active: true }; jobs.push(job); return job; }, clearTimeout(job) { job.active = false; } };
  const fire = (ms) => { const job = jobs.find(item => item.active && item.ms === ms); assert.ok(job, `timer ${ms}`); job.active = false; job.fn(); };
  const childScript = 'process.on("SIGTERM",()=>process.stdout.write("TERM_SEEN\\n"));process.stdout.write("READY\\n");setInterval(()=>{},1000);';
  const sentinel = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  let child; let result;
  const before = getEventListeners(process, 'SIGTERM').length;
  try {
    let ready; let termSeen;
    const readyPromise = new Promise(resolve => { ready = resolve; });
    const termPromise = new Promise(resolve => { termSeen = resolve; });
    const pending = spawnDetachedWithSignalForwarding(process.execPath, ['-e', childScript], {
      stdio: ['ignore', 'pipe', 'pipe'], timeoutMs: 1, cancelGraceMs: 2, closeGraceMs: 3, timers, /* fake-clock: injected timers; the test fires each queued job itself */
      onSpawn(value) { child = value; let text = ''; value.stdout.on('data', chunk => { text += String(chunk); if (text.includes('READY')) ready(); if (text.includes('TERM_SEEN')) termSeen(); }); },
    });
    await readyPromise;
    fire(1); await termPromise; fire(2);
    result = await pending;
    assert.equal(result.timedOut, true);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(result.lifecycle, 'closed');
    assert.equal(jobs.filter(job => job.active).length, 0);
    assert.equal(getEventListeners(process, 'SIGTERM').length, before);
    assert.throws(() => process.kill(child.pid, 0), error => error?.code === 'ESRCH');
    assert.doesNotThrow(() => process.kill(sentinel.pid, 0));
  } finally {
    try { sentinel.stdin.end(); } catch {}
    if (child?.pid && result?.lifecycle !== 'closed') { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    if (!result && child) { try { child.kill('SIGKILL'); } catch {} }
  }
});
test('leader exits before inherited output closes', { timeout: 300_000 }, async () => {
  const jobs = []; const timers = { setTimeout(fn, ms) { const job = { fn, ms, active: true }; jobs.push(job); return job; }, clearTimeout(job) { job.active = false; } };
  const fire = ms => { const job = jobs.find(item => item.active && item.ms === ms); assert.ok(job); job.active = false; job.fn(); };
  const childCode = 'process.on("SIGTERM",()=>process.stdout.write("TERM_SEEN\\n"));process.stdout.write("DESC_READY\\n");setInterval(()=>{},1000);';
  const leaderCode = `const {spawn}=require('node:child_process');process.stdin.once('data',()=>{spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:['ignore','inherit','inherit']});process.exit(0);});`;
  let child; let result; let exited = false;
  const before = getEventListeners(process, 'SIGTERM').length;
  try {
    let descReady; let termSeen; let leaderExit; const descReadyPromise = new Promise(resolve => { descReady = resolve; }); const termPromise = new Promise(resolve => { termSeen = resolve; }); const exitPromise = new Promise(resolve => { leaderExit = resolve; });
    const pending = spawnDetachedWithSignalForwarding(process.execPath, ['-e', leaderCode], { stdio: ['pipe', 'pipe', 'pipe'], timeoutMs: 1, cancelGraceMs: 2, closeGraceMs: 3, timers, /* fake-clock: injected timers; the test fires each queued job itself */
      onSpawn(value) { child = value; let text = ''; value.stdout.on('data', chunk => { text += String(chunk); if (text.includes('DESC_READY')) descReady(); if (text.includes('TERM_SEEN')) termSeen(); }); value.once('exit', () => { exited = true; leaderExit(); }); value.stdin.write('start\n'); },
    });
    await Promise.all([descReadyPromise, exitPromise]); assert.equal(exited, true); let settled = false; pending.then(() => { settled = true; }); await Promise.resolve(); assert.equal(settled, false);
    fire(1); await termPromise; fire(2); result = await pending;
    assert.equal(result.code, 0); assert.equal(result.timedOut, true); assert.equal(result.lifecycle, 'closed');
    assert.equal(jobs.filter(job => job.active).length, 0); assert.equal(getEventListeners(process, 'SIGTERM').length, before);
    // The SIGKILLed descendant stays a zombie group member until init reaps it, outside the launcher's control.
    await waitFor(() => { try { process.kill(-child.pid, 0); return false; } catch (error) { return error?.code === 'ESRCH'; } }, { label: 'leader process group reaped' });
  } finally { if (child?.pid && result?.lifecycle !== 'closed') try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
});
test('explicit controller registry parent links once and validates live ancestor identity', (t) => {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'controller-parent-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const parent=new ChildProcessRegistry({registryPath:path.join(directory,'parent.json')});
  const descriptor=parent.ownershipDescriptor();
  const child=new ChildProcessRegistry({registryPath:path.join(directory,'child.json'),parentRegistries:[descriptor],controllerParent:JSON.stringify(descriptor)});
  assert.equal(fs.readdirSync(`${descriptor.path}.delegates`).length,1);
  const {descendantState}=require('../tools/test-process-registry');assert.equal(descendantState(descriptor),'DEAD');child.register({id:'unverified-child'});assert.equal(descendantState(descriptor),'UNKNOWN');
  assert.throws(()=>new ChildProcessRegistry({registryPath:path.join(directory,'bad.json'),controllerParent:JSON.stringify({...descriptor,ownerStart:'wrong'})}),/controller.*parent/);
  assert.throws(()=>new ChildProcessRegistry({registryPath:path.join(directory,'malformed.json'),controllerParent:'not-json'}),/controller.*parent/);
  const aliased=path.join(directory,'parent-alias.json');fs.symlinkSync(descriptor.path,aliased);
  assert.throws(()=>new ChildProcessRegistry({registryPath:path.join(directory,'alias-child.json'),controllerParent:JSON.stringify({...descriptor,path:aliased})}),/controller.*parent/);
  assert.equal(fs.existsSync(path.join(directory,'alias-child.json')),false);
  assert.throws(()=>new ChildProcessRegistry({registryPath:path.join(directory,'unsafe.json'),parentRegistries:[{...descriptor,generation:'../escape'}]}),/parent/);
  assert.equal(fs.existsSync(path.join(directory,'unsafe.json')),false);
  assert.throws(()=>new ChildProcessRegistry({registryPath:path.join(directory,'bad-shape.json'),parentRegistries:[null]}),/parent/);
  assert.equal(fs.existsSync(path.join(directory,'bad-shape.json')),false);
});
test('default suite registry retains concurrent attempt rows under one generation', async (t) => {
  const rig = registryWriterWorld(t);
  const run = rig.start();
  await waitFor(() => rig.controls.length === 2 && rig.controls.every(control => control.child.stdout.listenerCount('data') > 0), { label: 'both modelled attempts own their output fences' });
  const live = JSON.parse(fs.readFileSync(run.registryPath, 'utf8'));
  assert.equal(live.children.length, 2, 'a second default registry construction must not erase the first live sibling');
  assert.deepEqual(live.children.map(row => row.state), ['running', 'running']);
  assert.equal(new Set(rig.writes.map(write => write.snapshot.generation)).size, 1);
  for (const control of rig.controls) control.close();
  const result = await run.pending;
  assert.equal(result.verdict, 'PASS');
  const ended = JSON.parse(fs.readFileSync(run.registryPath, 'utf8'));
  assert.equal(ended.generation, live.generation);
  assert.equal(ended.children.length, 2);
  assert.ok(ended.children.every(row => row.state === 'finished'));
});
test('default suite registry retains first attempts and a tail retry together', async (t) => {
  const rig = registryWriterWorld(t, { automatic: true, firstFailure: true });
  const run = rig.start({ files: [{ file: 'tests/a.test.js', attempts: 2 }, 'tests/b.test.js'] });
  const result = await run.pending;
  assert.equal(result.verdict, 'FLAKY', 'the intentionally modelled first failure keeps the existing retry verdict');
  assert.equal(result.tests.find(row => row.file === 'tests/a.test.js').attempts.length, 2);
  const ended = JSON.parse(fs.readFileSync(run.registryPath, 'utf8'));
  assert.equal(ended.children.length, 3, 'the tail retry must not overwrite either first-attempt record');
  assert.equal(new Set(rig.writes.map(write => write.snapshot.generation)).size, 1);
  assert.ok(ended.children.every(row => row.state === 'finished'));
});
test('default suite registry retains an invalid bundle and its fresh-single fallbacks', async (t) => {
  const rig = registryWriterWorld(t, { automatic: true, invalidBundle: true });
  const run = rig.start({ files: [{ bundle: { id: 'registry-members', files: ['tests/a.test.js', 'tests/b.test.js'] } }] });
  const result = await run.pending;
  assert.equal(result.verdict, 'PASS', 'the two fresh singles retain their real modelled first-pass outcomes');
  assert.equal(result.tests.length, 2);
  assert.equal(rig.controls.length, 3);
  const ended = JSON.parse(fs.readFileSync(run.registryPath, 'utf8'));
  assert.equal(ended.children.length, 3, 'the bundle and both fresh single records remain owned');
  assert.equal(new Set(rig.writes.map(write => write.snapshot.generation)).size, 1);
});
test('explicit registry injection remains the suite writer without creating a default', async (t) => {
  const rig = registryWriterWorld(t, { injected: true, automatic: true });
  const run = rig.start();
  assert.equal((await run.pending).verdict, 'PASS');
  assert.equal(rig.launcher.registry, rig.registry);
  assert.equal(rig.registry.snapshot().children.length, 2);
  assert.equal(fs.existsSync(run.registryPath), false);
  assert.equal(rig.writes.length, 0);
});
test('independent concurrent suites on one launcher keep separate default registry generations', async (t) => {
  const rig = registryWriterWorld(t, { automatic: true });
  const a = rig.start({ runName: 'run-a', files: ['tests/a.test.js'] });
  const b = rig.start({ runName: 'run-b', files: ['tests/b.test.js'] });
  const results = await Promise.all([a.pending, b.pending]);
  assert.ok(results.every(result => result.verdict === 'PASS'));
  const first = JSON.parse(fs.readFileSync(a.registryPath, 'utf8'));
  const second = JSON.parse(fs.readFileSync(b.registryPath, 'utf8'));
  assert.notEqual(first.generation, second.generation);
  assert.equal(first.children.length, 1); assert.equal(second.children.length, 1);
  assert.equal(first.children[0].file, 'tests/a.test.js');
  assert.equal(second.children[0].file, 'tests/b.test.js');
  assert.equal(rig.launcher.registry, undefined, 'the default owner must not become mutable launcher-global configuration');
});
test('default suite registry stays uncreated when dispatch fails before any attempt owns it', async (t) => {
  const rig = registryWriterWorld(t);
  const failure = Object.freeze(new Error('modelled pre-dispatch failure'));
  const spec = { file: 'tests/a.test.js' };
  Object.defineProperty(spec, 'bundle', { get() { throw failure; } });
  const run = rig.start({ files: [spec] });
  await assert.rejects(run.pending, error => error === failure);
  assert.equal(rig.controls.length, 0);
  assert.equal(rig.writes.length, 0);
  assert.equal(fs.existsSync(run.registryPath), false);
});
test('diagnostic notification reaches the known Node child and its Node test-file child, never a non-Node descendant', { timeout: 300_000 }, async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-diagnostic-node-child-')));
  const root = path.join(base, 'world');
  const runRoot = path.join(base, 'run');
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  fs.mkdirSync(runRoot);
  const helperScriptPath = writeFixture(base, 'diagnostic-helper.sh', diagnosticNotificationHelperScript());
  const control = {
    script: helperScriptPath,
    helperPid: path.join(base, 'HELPER_PID'),
    helperReady: path.join(base, 'HELPER_READY'),
    diagnosticReached: path.join(base, 'HELPER_SIGUSR2_REACHED'),
    helperGroup: path.join(base, 'HELPER_PGID'),
  };
  const rel = 'tests-integration/diagnostic-group-signal.test.js';
  writeFixture(root, rel, diagnosticNotificationFixtureSource({
    scriptPath: control.script,
    helperPidFile: control.helperPid,
    helperReadyFile: control.helperReady,
    diagnosticReachedFile: control.diagnosticReached,
    helperGroupFile: control.helperGroup,
  }));
  // The explicit result directory's own path contains a
  // SPACE. The child's temporary CAPTURE stays the runRoot directory composed
  // into NODE_OPTIONS (asserted below, unchanged -- a spaced option value would
  // have to be quoted, which is the parsing scope this repair must not add);
  // only the DURABLE copy is owned by this result directory.
  const resultPath = path.join(base, 'result dir', 'result.json');
  const launched = { children: [], nodeOptions: [] };
  // A REAL spawn wrapper: command, arguments and environment are forwarded
  // VERBATIM (no test argument is filtered or rewritten, no env field is dropped).
  // It exists only to observe the ONE actual Node child the launcher owns -- the
  // exact process the diagnostic notification has to be addressed to -- and to
  // read the composed NODE_OPTIONS capture directory back off that real spawn.
  const observingSpawn = (command, args, options) => {
    const child = spawn(command, args, options);
    launched.children.push(child);
    launched.nodeOptions.push(options?.env?.NODE_OPTIONS ?? null);
    return child;
  };
  // Two INDEPENDENT facts, deliberately not one: `closureProven` says the native
  // processes really retired (the launcher's own group TERM/KILL), while
  // `worldCleanupEligible` is set only AFTER every assertion below has passed -- so a
  // RED run always keeps its private world (receipt, report, markers, helper script)
  // for its owner to inspect, even when the native closure was positive.
  let closureProven = false;
  let worldCleanupEligible = false;
  try {
    const receipt = await runProjectTestFiles({
      project: 'root',
      projectRoot: root,
      repoRoot: root,
      files: [rel],
      concurrency: 1,
      mode: 'development',
      lane: 'integration',
      runRoot,
      resultPath,
      timingsPath: path.join(base, 'timings.json'),
      streaksPath: path.join(base, 'quarantine-streaks.json'),
      flakyLedgerPath: path.join(base, 'flake-events.jsonl'),
      quarantinePath: path.join(base, 'quarantine.json'),
      attempts: 1,
      noCache: true,
      quiet: true,
      // The producer's own broker/SLOT ancestry is inherited unchanged: no private
      // broker, no --no-broker.
      baseEnv: inheritedProducerEnv(),
      tree: 'a'.repeat(40),
      artifactDigest: 'b'.repeat(64),
      // The EXISTING explicit test seams, so the CONTROLLED hang requests its
      // diagnostic promptly without changing any production tier constant. These
      // bound a deliberately stalled child's deadline behaviour; the driver below
      // awaits the real adapter completion and never asserts a wall-clock threshold.
      postTestStallGraceMs: 100, /* timing-keep: one-sided; the fixture's pending test never emits again (its new Promise(() => {})) */
      // Above the production default: the launcher stops waiting as soon as
      // the child's report is fully written, so this is only the cap.
      reportGraceMs: hangGuardMsFor(),
      spawnImpl: observingSpawn,
    });
    const row = receipt.result.tests.find((testRow) => testRow.file === rel);
    assert.ok(row, `the suite must report the real fixture file (${rel}); got ${JSON.stringify(receipt.result.tests.map((testRow) => testRow.file))}`);
    const attempt = row.attempts[0];
    // Read every owned native artifact BEFORE this fixture removes its own world.
    // On darwin the same list also carries a native `sample.<pid>.txt` per
    // stalled direct Node child; this case is about the SIGUSR2 JSON reports only.
    // A recorded reference is EITHER the new absolute destination
    // owned by this result's outputRoot, OR the legacy project-relative
    // `tests/.results/reports/...` string resolved against the project root.
    // Neither base is assumed for the other.
    const resolveRecordedReport = (recorded) => (path.isAbsolute(recorded) ? recorded : path.resolve(root, recorded));
    const reports = (attempt.diagnosticReports || []).filter((recorded) => recorded.endsWith('.json')).map((recorded) => {
      const reportPath = resolveRecordedReport(recorded);
      const exists = fs.existsSync(reportPath);
      const parsed = exists ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : null;
      return {
        reportRelPath: recorded,
        reportPath,
        exists,
        processId: parsed?.header?.processId ?? null,
        trigger: parsed?.header?.trigger ?? null,
      };
    });
    const helperPid = Number(fs.readFileSync(control.helperPid, 'utf8').trim());
    const helperSawReady = fs.existsSync(control.helperReady);
    const helperGroup = Number(fs.readFileSync(control.helperGroup, 'utf8').trim());
    const diagnosticMarker = fs.existsSync(control.diagnosticReached)
      ? fs.readFileSync(control.diagnosticReached, 'utf8').trim()
      : null;
    assert.equal(launched.children.length, 1, 'the launcher must own exactly one actual Node child for this one-file suite');
    const childPid = launched.children[0].pid;
    // The launcher's own child is the `node --test` PARENT, and
    // the process that actually hangs is the per-file child it spawns. That child is
    // identified from the kill-time process-tree sample the launcher ALREADY takes
    // (`processTreeAtKill`: the row whose ppid is the launcher's child and whose
    // executable is Node) -- never from a guess, and never from a signal the test
    // sends itself. Its presence is asserted below before anything is concluded from
    // it, so this case cannot pass vacuously.
    const killTree = Array.isArray(attempt.processTreeAtKill) ? attempt.processTreeAtKill : [];
    const testFileChild = killTree.find((treeRow) => treeRow && treeRow.ppid === childPid
      && path.basename(String(treeRow.command || '').trim().split(/\s+/)[0] || '') === 'node');
    const testFileChildPid = testFileChild ? testFileChild.pid : null;
    // Retirement is observed with the READ-ONLY probe the guidance sanctions; the
    // launcher's own group TERM/KILL is the only thing that ever signals here, so a
    // retired helper is evidence the teardown really reached the fixture's group.
    await waitFor(() => diagnosticProcessRetired(childPid), {
      intervalMs: 25,
      label: `diagnostic case: the launched Node child ${childPid} retired by the launcher's own teardown`,
    });
    await waitFor(() => diagnosticProcessRetired(helperPid), {
      intervalMs: 25,
      label: `diagnostic case: the /bin/bash helper ${helperPid} retired by the launcher's own group teardown`,
    });
    closureProven = true;
    const facts = JSON.stringify({
      verdict: attempt.verdict, postTestStall: attempt.postTestStall, timedOut: attempt.timedOut,
      exitHang: attempt.exitHang, signal: attempt.signal, exitCode: attempt.exitCode, cause: attempt.cause,
      cleanup: attempt.cleanup, childPid, testFileChildPid, processTreeAtKill: attempt.processTreeAtKill,
      helperPid, helperSawReady, helperGroup, reports, diagnosticMarker,
      world: base,
    });
    // The recorded incident shape: the file emitted its first real record and then
    // stayed live, so the post-test stall -- not the process timeout -- is what asked
    // for the diagnostic, and the attempt is a FAIL even though its only record passed.
    assert.equal(attempt.postTestStall, true, `the post-test stall must be what requested the diagnostic: ${facts}`);
    assert.equal(attempt.timedOut, false, `the diagnostic path here is the post-test stall, not the process timeout: ${facts}`);
    assert.equal(attempt.verdict, 'FAIL', `a stalled file is a FAIL even though every record so far passed: ${facts}`);
    assert.equal(helperSawReady, true, `the /bin/bash helper must really have published READY before the stall: ${facts}`);
    // The ordinary teardown still ran to completion, for the child AND its helper.
    assert.equal(attempt.cleanup.terminal, true, `the child's termination finished before the receipt was written: ${facts}`);
    assert.equal(attempt.cleanup.ok, true, `lease and fixture cleanup both completed: ${facts}`);
    assert.equal(attempt.cleanup.lease.ok, true, `the host lease was returned: ${facts}`);
    assert.equal(attempt.cleanup.fixture.ok, true, `the disposable fixture world was removed: ${facts}`);
    // Anti-vacuity: the helper's own process group really IS the negative pid a group
    // broadcast signals (the launcher spawns its child detached, so the child is the
    // group leader and the fixture -- and therefore its non-detached /bin/bash
    // helper -- inherits that group), and the group teardown above really is what
    // retired it.
    assert.equal(helperGroup, childPid, `the /bin/bash helper must really be in the launcher child's own process group -- the negative pid a group broadcast signals -- for this case to prove anything: ${facts}`);
    // Anti-vacuity for everything below: the kill-time sample really did contain the
    // per-file child (the launcher's own direct child, run through `node --test`).
    assert.ok(testFileChild,
      `the kill-time process tree must contain the \`node --test\` test-file child (the launcher child's own Node child) for this case to prove anything: ${facts}`);
    // The notification reached the two processes that can answer it: the launcher's
    // own child, and the test-file child it spawned (the one that actually hangs) ...
    assert.ok(reports.length > 0, `the diagnostic notification must produce a report from the known Node child: ${facts}`);
    assert.deepEqual(reports.filter((report) => !report.exists).map((report) => report.reportRelPath), [],
      `every recorded report path must exist and be readable before this fixture removes its world: ${facts}`);
    assert.ok(reports.some((report) => report.processId === childPid),
      `the report-capable Node child the launcher actually launched (pid ${childPid}) must be the process the notification reached: ${facts}`);
    // ... exactly those two, and nothing else: one report each, no duplicate
    // delivery, and no process in the group outside {launcher child, its Node
    // test-file child} may have been notified -- Node or not.
    assert.equal(reports.length, 2,
      `the notification must be delivered exactly once to the known Node child (pid ${childPid}) and exactly once to its Node test-file child (pid ${testFileChildPid}): ${facts}`);
    assert.deepEqual([...new Set(reports.map((report) => report.processId))].sort((a, b) => a - b),
      [childPid, testFileChildPid].sort((a, b) => a - b),
      `the diagnostic notification must reach the launcher's own child and its Node test-file child alone; every other process in the group must keep its default disposition: ${facts}`);
    // ... and the non-Node descendant must never have seen it.
    assert.equal(diagnosticMarker, null,
      `the fixture's non-Node /bin/bash helper received SIGUSR2 (its own trap proof: ${JSON.stringify(diagnosticMarker)}): ${facts}`);
    // -----------------------------------------------------------------------
    // Custody: the receipt owner here is
    // EXTERNAL (result.json is written outside this disposable checkout), so
    // every report reference must be an absolute path inside that result's OWN
    // published evidence owner (`cacheEvidenceRoot` -- the real outputRoot, not
    // merely its `.output` parent) -- and the TEMPORARY capture (NODE_OPTIONS
    // --report-directory, under runRoot) must be exactly what the child was told.
    // -----------------------------------------------------------------------
    const resultOutputRoot = receipt.result.cacheEvidenceRoot;
    assert.ok(reports.length > 0, `the custody proof needs at least one recorded report: ${facts}`);
    assert.equal(typeof resultOutputRoot, 'string', `the receipt must publish the owner its diagnostics were written under: ${facts}`);
    assert.equal(path.isAbsolute(resultOutputRoot), true, `the published evidence owner must be absolute, got ${resultOutputRoot}`);
    assert.equal(resultOutputRoot.includes('result dir'), true,
      `this case must really exercise a SPACED result directory: ${resultOutputRoot}`);
    assert.notEqual(resultOutputRoot, path.join(path.dirname(resultPath), '.output'),
      `the owner is the suite's own .output/<suiteId> root, never that root's parent: ${resultOutputRoot}`);
    assert.deepEqual(reports.filter((report) => !path.isAbsolute(report.reportRelPath)).map((report) => report.reportRelPath), [],
      `an explicit resultPath records ABSOLUTE report references (the result owner, not this checkout): ${facts}`);
    assert.deepEqual(reports.filter((report) => !report.reportPath.startsWith(resultOutputRoot + path.sep)).map((report) => report.reportPath), [],
      `every recorded report must live under the explicit result's own evidence owner (${resultOutputRoot}): ${facts}`);
    const reportLeaves = reports.map((report) => path.relative(resultOutputRoot, report.reportPath).split(path.sep));
    assert.deepEqual(reportLeaves.filter((segments) => segments[0] !== 'reports').map((segments) => segments.join('/')), [],
      `every recorded report must sit in the owner's own reports/<suiteId>-${process.pid}/ leaf (${resultOutputRoot}): ${facts}`);
    assert.deepEqual(reportLeaves.filter((segments) => !new RegExp(`-${process.pid}$`).test(segments[1])).map((segments) => segments.join('/')), [],
      `the per-process isolation segment must end with -${process.pid}: ${facts}`);
    assert.deepEqual(reports.filter((report) => report.reportPath === runRoot || report.reportPath.startsWith(runRoot + path.sep)).map((report) => report.reportPath), [],
      `no recorded report may point into the run's temporary root (${runRoot}): ${facts}`);
    const composedNodeOptions = launched.nodeOptions.filter((value) => typeof value === 'string');
    assert.equal(composedNodeOptions.length, 1,
      `the launcher owns exactly one child, so exactly one composed NODE_OPTIONS: ${facts}`);
    const captureMatch = /--report-directory=(\S+)/.exec(composedNodeOptions[0]);
    assert.ok(captureMatch, `the launcher must compose --report-directory into the known Node child's NODE_OPTIONS: ${facts}`);
    const captureDir = path.resolve(captureMatch[1]);
    assert.ok(captureDir.startsWith(path.join(runRoot, 'reports') + path.sep),
      `the temporary capture directory stays under runRoot, unchanged by the fix: ${captureDir}`);
    assert.equal(captureDir.startsWith(resultOutputRoot + path.sep), false,
      `the result owner is never used as the child's capture directory: ${captureDir}`);
    assert.equal(captureDir.includes('result dir'), false,
      `a SPACED result owner is never used as the child's NODE_OPTIONS capture directory: ${captureDir}`);
    // Snapshot the bytes this receipt references, then delete exactly what the run
    // was disposable inside -- the source checkout and runRoot -- and prove the
    // same bytes are still at the same absolute paths afterwards. (This holds
    // because THIS case's result store is external to both; the absolute
    // reference is what makes the path unambiguous, not what makes it survive.)
    const sha256File = (target) => crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    const reportSnapshots = reports.map((report) => ({ reportPath: report.reportPath, digest: sha256File(report.reportPath) }));
    const receiptDigest = sha256File(resultPath);
    const rawOutputDigest = sha256File(attempt.outputPath);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(runRoot, { recursive: true, force: true });
    for (const snapshot of reportSnapshots) {
      assert.equal(fs.existsSync(snapshot.reportPath), true,
        `a recorded report of THIS external result store must survive removal of the source checkout and runRoot: ${snapshot.reportPath}`);
      assert.equal(sha256File(snapshot.reportPath), snapshot.digest,
        `a recorded report's bytes must be unchanged after source+runRoot removal: ${snapshot.reportPath}`);
    }
    assert.equal(sha256File(resultPath), receiptDigest,
      'the external receipt bytes are unchanged by source+runRoot removal');
    assert.equal(sha256File(attempt.outputPath), rawOutputDigest,
      'the retained raw output bytes are unchanged by source+runRoot removal');
    // Every assertion above passed AND the native closure was proven: only now may
    // this case delete the private world it just inspected.
    worldCleanupEligible = true;
  } finally {
    // A RED run -- plus any run whose native closure was not proven -- keeps its
    // private world so its owner can read the receipt, the diagnostic report, the
    // helper script and the marker files instead of losing them to cleanup.
    if (worldCleanupEligible) fs.rmSync(base, { recursive: true, force: true });
    else process.stderr.write(`[diagnostic-node-child] private world retained at ${base} (native closure ${closureProven ? 'proven' : 'NOT proven'}, cleanup eligible ${worldCleanupEligible})\n`);
  }
});
test('the launcher samples the stalled test-file child once, and the sample it wrote is retained', { timeout: 300_000 }, async (t) => {
  if (process.platform !== 'darwin') { t.skip('the native sample path is darwin-only'); return; }
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-exit-stall-')));
  const sampler = makeSamplerSeam({ writeSample: true });
  let worldCleanupEligible = false;
  try {
    const { root, attempt, childPid, testFileChild } = await runExitStall(base, sampler);
    const samples = (attempt.diagnosticReports || []).filter((rel2) => /(^|\/)sample\.\d+\.txt$/.test(rel2)).map((sampleRelPath) => {
      // The SAME absolute-or-legacy rule the JSON-report reader above
      // uses -- this run takes an explicit resultPath, so the launcher now records
      // ABSOLUTE references under that result's own outputRoot, while the legacy
      // default stays project-relative. Neither base is assumed for the other.
      const samplePath = path.isAbsolute(sampleRelPath) ? sampleRelPath : path.join(root, sampleRelPath);
      const exists = fs.existsSync(samplePath);
      return { sampleRelPath, exists, bytes: exists ? fs.statSync(samplePath).size : 0, text: exists ? fs.readFileSync(samplePath, 'utf8') : null };
    });
    const stderr = String(attempt.stderr || '');
    const facts = JSON.stringify({
      verdict: attempt.verdict, postTestStall: attempt.postTestStall, timedOut: attempt.timedOut,
      exitHang: attempt.exitHang, childPid, testFileChildPid: testFileChild?.pid ?? null,
      diagnosticReports: attempt.diagnosticReports, samples, sampleCalls: sampler.calls,
      stderrTail: stderr.slice(-1500), world: base,
    });
    assert.equal(attempt.postTestStall, true, `the post-test stall fired: ${facts}`);
    assert.equal(attempt.timedOut, false, `the stall, not the process timeout: ${facts}`);
    assert.equal(attempt.exitHang, true, `every record ok, no plan: the exit-hang signature: ${facts}`);
    assert.ok(testFileChild, `the kill-time tree holds the stalled test-file child: ${facts}`);
    // Exactly one `sample` invocation, naming the stalled test-file child -- never the
    // launcher's own `node --test` child, a non-Node process, or a foreign pid.
    assert.deepEqual(sampler.calls.map((call) => call.command), ['/usr/bin/sample'],
      `the launcher asked for exactly one native sample: ${facts}`);
    const sampleCall = sampler.calls[0];
    assert.equal(sampleCall.pid, testFileChild.pid, `the sample names the stalled test-file child: ${facts}`);
    assert.notEqual(sampleCall.pid, childPid, `the sample never names the launcher's own child: ${facts}`);
    assert.equal(sampleCall.live, true, `the sampled target was a live process at the moment of the call: ${facts}`);
    assert.deepEqual(sampleCall.argv.slice(0, 3), [String(testFileChild.pid), '1', '-file'],
      `the production argv shape: pid, one second, -file <path>: ${facts}`);
    assert.equal(path.basename(String(sampleCall.samplePath)), `sample.${testFileChild.pid}.txt`,
      `the sample's file name is derived from the sampled pid: ${facts}`);
    // ... and what diagnosticReports lists IS that artifact: written by this call, at
    // the path the launcher passed, non-empty, and carried into the persistent world.
    assert.equal(sampleCall.wrote, true, `the sampler really wrote its file (${sampleCall.writeError}): ${facts}`);
    assert.deepEqual(samples.map((sample) => path.basename(sample.sampleRelPath)), [`sample.${testFileChild.pid}.txt`],
      `diagnosticReports names exactly one sample, of the stalled test-file child: ${facts}`);
    assert.ok(samples[0].exists && samples[0].bytes > 0, `the retained sample exists and is non-empty: ${facts}`);
    assert.equal(samples[0].text, SAMPLE_PLACEHOLDER,
      `the retained artifact is the file this sample wrote, at the path the launcher was handed: ${facts}`);
    // Ordinary teardown: the child, and the stalled child it sampled, are both gone.
    assert.equal(attempt.cleanup.terminal, true, `the child's termination finished before the receipt was written: ${facts}`);
    assert.equal(attempt.cleanup.ok, true, `lease and fixture cleanup both completed: ${facts}`);
    await waitFor(() => diagnosticProcessRetired(childPid), {
      intervalMs: 25, label: `exit-stall: the launched node --test child ${childPid} retired`,
    });
    await waitFor(() => diagnosticProcessRetired(testFileChild.pid), {
      intervalMs: 25, label: `exit-stall: the sampled test-file child ${testFileChild.pid} retired`,
    });
    worldCleanupEligible = true;
  } finally {
    if (worldCleanupEligible) fs.rmSync(base, { recursive: true, force: true });
    else process.stderr.write(`[exit-stall] private world retained at ${base}\n`);
  }
});
// The fault control for the case above: a sampler that runs and produces nothing
// (the recorded gate shape) must leave NO sample entry and invent no success -- and
// must not cost the attempt its own verdict, because sampling is best-effort.
test('fault control: a sampler that produces no file records no sample and invents no success', { timeout: 300_000 }, async (t) => {
  if (process.platform !== 'darwin') { t.skip('the native sample path is darwin-only'); return; }
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-exit-stall-fault-')));
  const sampler = makeSamplerSeam({ writeSample: false });
  let worldCleanupEligible = false;
  try {
    const { attempt, testFileChild } = await runExitStall(base, sampler);
    const samples = (attempt.diagnosticReports || []).filter((rel2) => /(^|\/)sample\.\d+\.txt$/.test(rel2));
    const facts = JSON.stringify({
      verdict: attempt.verdict, postTestStall: attempt.postTestStall, timedOut: attempt.timedOut,
      exitHang: attempt.exitHang, diagnosticReports: attempt.diagnosticReports,
      samples, sampleCalls: sampler.calls, world: base,
    });
    // The call really happened, for the real stalled child: this is not "the launcher
    // never got as far as sampling".
    assert.deepEqual(sampler.calls.map((call) => call.command), ['/usr/bin/sample'], `the sampler was invoked exactly once: ${facts}`);
    assert.equal(sampler.calls[0].pid, testFileChild?.pid, `...for the stalled test-file child: ${facts}`);
    assert.equal(sampler.calls[0].wrote, false, `...and produced no file of its own: ${facts}`);
    assert.deepEqual(samples, [], `no sample is recorded when the sampler produced none: ${facts}`);
    assert.equal(attempt.verdict, 'FAIL', `the stalled file is still a FAIL: ${facts}`);
    assert.equal(attempt.postTestStall, true, `...requested by the post-test stall: ${facts}`);
    assert.equal(attempt.exitHang, true, `...with the exit-hang signature intact: ${facts}`);
    assert.equal(attempt.cleanup.terminal, true, `...and the ordinary teardown still completed: ${facts}`);
    worldCleanupEligible = true;
  } finally {
    if (worldCleanupEligible) fs.rmSync(base, { recursive: true, force: true });
    else process.stderr.write(`[exit-stall-fault] private world retained at ${base}\n`);
  }
});
test('real native singles and bundles cannot qualify after exact fixture removal faults', async () => {
  const originalRm = fs.rmSync;
  const originalWrite = process.stdout.write;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-cleanup-qualification-')));
  try {
    for (const mode of ['development', 'release']) {
      for (const bundle of [false, true]) {
        for (const failing of [false, true]) {
          const caseRoot = path.join(root, `${mode}-${bundle}-${failing}`);
          fs.mkdirSync(path.join(caseRoot, 'tests-integration'), { recursive: true });
          const files = [writeFixture(caseRoot, 'tests-integration/a.test.js', `require('node:test')('native passing identity', () => {});\n`)];
          if (bundle) files.push(writeFixture(caseRoot, 'tests-integration/b.test.js', `require('node:test')('native failing identity', () => { ${failing ? "require('node:assert/strict').fail('controlled native failure text');" : ''} });\n`));
          else if (failing) fs.writeFileSync(files[0], "require('node:test')('native failing identity', () => require('node:assert/strict').fail('controlled native failure text'));\n");
          const quarantinePath = path.join(caseRoot, 'controlled-quarantine.json');
          const streaksPath = path.join(caseRoot, 'streaks.json');
          const seededStreaks = {};
          if (!bundle && !failing) {
            const created = new Date();
            const expires = new Date(created.getTime() + 7 * 86400000);
            const entries = ['native passing identity', '(file)'].map(name => ({ file: 'tests-integration/a.test.js', test: name,
              owner: 'example', created: created.toISOString(), expires: expires.toISOString(),
              evidence: 'Controlled fixture: tests-integration/test-process-launcher.test.js asserts native success with exact-root fixture removal denied; no production quarantine claim' }));
            for (const entry of entries) seededStreaks[quarantineLib.quarantineKey(entry.file, entry.test)] = quarantineLib.REMOVAL_STREAK_THRESHOLD - 1;
            fs.writeFileSync(quarantinePath, JSON.stringify({ entries }));
            fs.writeFileSync(streaksPath, JSON.stringify(seededStreaks));
          }
          let spawned = 0;
          let faultCount = 0;
          let fixtureRoot;
          fs.rmSync = function(target, ...args) {
            if (target === fixtureRoot) { faultCount += 1; throw Object.assign(new Error('controlled fixture cleanup denied'), { code: 'EACCES' }); }
            return originalRm.call(this, target, ...args);
          };
          const printed = [];
          process.stdout.write = function(chunk, ...args) {
            printed.push(String(chunk));
            return originalWrite.call(this, chunk, ...args);
          };
          const receipt = await runProjectTestFiles({ project: 'root', projectRoot: caseRoot, repoRoot: path.resolve(__dirname, '..'),
            files: bundle ? [{ bundle: { id: 'cleanup-fault', files: files.map(file => path.relative(caseRoot, file)) } }] : files,
            concurrency: 1, attempts: 3, noCache: true, quiet: true, mode, baseEnv: inheritedProducerEnv(),
            lane: 'integration', runRoot: path.join(caseRoot, 'run'), resultPath: path.join(caseRoot, 'result.json'),
            timingsPath: path.join(caseRoot, 'timings.json'), flakyLedgerPath: path.join(caseRoot, 'flakes.jsonl'), streaksPath, quarantinePath,
            spawnImpl(command, args, options) { spawned += 1; fixtureRoot = options.env.CTM_TEST_TMP_ROOT; return require('node:child_process').spawn(command, args, options); },
          });
          fs.rmSync = originalRm;
          process.stdout.write = originalWrite;
          assert.equal(spawned, 1, 'unverified cleanup prevents all retry/salvage bodies');
          assert.equal(faultCount, 1);
          assert.equal(fs.lstatSync(fixtureRoot).isDirectory(), true, 'refusing qualification is not removal evidence');
          assert.equal(receipt.result.verdict, failing ? 'FAIL' : 'INCONCLUSIVE');
          assert.equal(receipt.exitCode, failing ? 1 : 3);
          assert.equal(receipt.result.cachedCount, 0);
          assert.deepEqual(receipt.result.flaky, []);
          if (!bundle && !failing) {
            assert.deepEqual(JSON.parse(fs.readFileSync(streaksPath, 'utf8')), seededStreaks, 'native passing records and synthetic entries receive no removal credit from unverified cleanup');
            assert.equal(printed.some(line => line.includes('consider removing it from quarantine.json')), false, 'unverified cleanup cannot authorize a quarantine-removal prompt');
          }
          for (const row of receipt.result.tests) {
            const attempt = row.attempts[0];
            assert.equal(row.attempts.length, 1);
            assert.equal(row.qualification.ok, false);
            assert.equal(attempt.cleanup.ok, false);
            assert.equal(attempt.cleanup.fixture.ok, false);
            assert.equal(attempt.cleanup.lease.ok, true);
            assert.equal(attempt.cleanup.terminal, true);
            assert.equal(attempt.spawnErrorCode, null);
            assert.equal(attempt.rootExists, true);
            assert.equal(shadowCompareAttemptVerdict(attempt).ok, true, 'native comparison remains native');
            const output = fs.readFileSync(attempt.outputPath, 'utf8');
            assert.match(output, /^# tests [12]$/m);
            assert.match(output, /^# fail [01]$/m);
            assert.match(output, /^# duration_ms /m);
            if (attempt.failed.length) {
              assert.equal(row.verdict, 'FAIL');
              assert.match(output, /controlled native failure text/);
              assert.ok(attempt.failed.some(item => item.test === 'native failing identity'));
            } else {
              assert.equal(attempt.verdict, 'PASS');
              assert.equal(attempt.exitCode, 0);
              assert.equal(row.verdict, 'INCONCLUSIVE');
            }
          }
          if (fs.existsSync(path.join(caseRoot, 'flakes.jsonl'))) {
            const events = fs.readFileSync(path.join(caseRoot, 'flakes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
            assert.ok(events.every(event => event.cause === 'infra'), 'resource uncertainty cannot become test flakiness');
            assert.ok(events.some(event => /cleanup/i.test(event.detail)), 'qualification evidence stays readable');
          }
          process.stdout.write(`REAL_EVIDENCE_MARKER ${JSON.stringify({ mode, bundle, failing, spawned, faultCount, retainedFixture: true, exitCode: receipt.exitCode, result: receipt.result })}\n`);
        }
      }
    }
  } finally {
    fs.rmSync = originalRm;
    process.stdout.write = originalWrite;
    originalRm(root, { recursive: true, force: true });
  }
});
test('real cleanup faults stop the first-attempt unit and refuse PASS/FAIL cache recording (private cache collector)', async () => {
  const originalRm = fs.rmSync;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-cleanup-cache-')));
  try {
    for (const changedTest of [false, true]) {
      for (const failing of [false, true]) {
        const caseRoot = path.join(root, `${changedTest}-${failing}`);
        fs.mkdirSync(path.join(caseRoot, 'tests-integration'), { recursive: true });
        const file = writeFixture(caseRoot, 'tests-integration/native.test.js', `require('node:test')('native cache identity', () => { ${failing ? "require('node:assert/strict').fail('cache failure control');" : ''} });\n`);
        let fixtureRoot;
        let spawned = 0;
        const records = [];
        fs.rmSync = function(target, ...args) {
          if (target === fixtureRoot) throw Object.assign(new Error('controlled cleanup denied'), { code: 'EACCES' });
          return originalRm.call(this, target, ...args);
        };
        const launcher = new TestProcessLauncher({ scheduler: new TestResourceScheduler({ maxConcurrent: 1 }),
          resultCache: { lookup: () => null, record: (...args) => records.push(args) },
          spawnImpl(command, args, options) { spawned += 1; fixtureRoot = options.env.CTM_TEST_TMP_ROOT; return require('node:child_process').spawn(command, args, options); },
        });
        const result = await launcher.runSuite({ project: 'root', rootDir: caseRoot, runRoot: path.join(caseRoot, 'run'), lane: 'integration', mode: 'development',
          files: [{ file, resources: ['pure'], attempts: 3, changedTest, cache: { eligible: true, digest: 'd'.repeat(64) } }], baseEnv: inheritedProducerEnv(),
          tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64), resultPath: path.join(caseRoot, 'result.json') });
        fs.rmSync = originalRm;
        assert.equal(spawned, 1);
        assert.equal(result.verdict, failing ? 'FAIL' : 'INCONCLUSIVE');
        assert.deepEqual(records, []);
        assert.equal(result.tests[0].attempts.length, 1);
        assert.equal(result.tests[0].attempts[0].changedTestValidation === true, changedTest);
        assert.equal(result.tests[0].attempts[0].cleanup.fixture.ok, false);
        assert.match(fs.readFileSync(result.tests[0].attempts[0].outputPath, 'utf8'), /^# tests 1$/m);
      }
    }
  } finally {
    fs.rmSync = originalRm;
    originalRm(root, { recursive: true, force: true });
  }
});
