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
const { waitFor, hangGuardMsFor } = require('../tools/wait-for');
// The EXISTING test-only native control carrier (tests/helpers/native-control-pipes.js). This owner
// consumes it for its own explicitly owned `node --test` file programs: it never rewrites a
// production command, and the marker-bearing `node -e` form that file also supports is not used here.
const { controlSource, createNativeControlSession } = require('../tests/helpers/native-control-pipes');
function writeFixture(root, name, source) {
  const file = path.join(root, name);
  fs.writeFileSync(file, source);
  return file;
}
// ---------------------------------------------------------------------------
// The successful-loan closure contract: the existing
// `_runAttempt` must OWN its actual
// returned child until that child's real native close, and every lease release
// must be observed only AFTER that close. These cells drive the REAL
// `_runAttempt` against a REAL spawned `node --test` child whose lifetime is
// held open by a private GO control, and they observe that child INDEPENDENTLY:
// the observation is attached inside `spawnImpl`, immediately BEFORE the child
// is returned, so it fires first for the one real close and can never be a
// wrapper around the launcher's own fence. A real TestResourceScheduler with an
// in-memory broker keeps the lease accounting real -- no fake PID, no fabricated
// `held()` count. No port bind, socket, server, DB or primary job is created
// outside os.tmpdir(); every child below belongs to the cell that spawned it.
// ---------------------------------------------------------------------------

// A COMPLETE in-memory slot broker for the real scheduler: every member the
// actual caller reads is implemented -- `excludedPorts` (read by the scheduler
// constructor), `acquire`, the per-lease `ports`/`resource`/`release`, and
// `held()` returning the broker's OWN live claim count (never a fabricated 0,
// which would silently turn a real ownership fact into a constant).
function l2CompleteBroker() {
  const state = {
    held: 0,
    acquireCalls: 0,
    releaseCalls: 0,
    behavior: 'success',
    behaviorFor: null,
    onRelease: null,
    cleanupError: Object.assign(new Error('l2 synthetic raw cleanup refusal'), { code: 'L2_RAW_CLEANUP' }),
  };
  const broker = {
    excludedPorts: [],
    async acquire(request = {}) {
      state.acquireCalls += 1;
      const index = state.acquireCalls;
      const blockStart = 46000 + index * 64;
      let claimed = true;
      state.held += 1;
      return {
        slot: index,
        ports: { start: blockStart, end: blockStart + 63 },
        resource: { synthetic: true, index, id: request.phase || null, ports: false },
        exclusive: null,
        descriptor: null,
        release: () => {
          state.releaseCalls += 1;
          if (typeof state.onRelease === 'function') state.onRelease({ releaseCalls: state.releaseCalls });
          const behavior = typeof state.behaviorFor === 'function'
            ? state.behaviorFor(state.releaseCalls)
            : state.behavior;
          if (behavior === 'throw') throw state.cleanupError;
          if (behavior === 'refuse') return false;
          if (claimed) { claimed = false; state.held -= 1; }
          return true;
        },
      };
    },
    held: () => state.held,
  };
  return { broker, state };
}
// The INDEPENDENT native observation: attached inside spawnImpl, before the child
// is handed to the launcher, so it is neither the launcher's own fence nor a
// detached-helper API. Every actual child also gets its OWN close Promise,
// RETained in `closeTasks`, so a cell can positively join the exact children it
// started during teardown instead of trusting a global side effect.
//
// `directControl` is a FIXTURE-ONLY control: Node 25.2.1's DEFAULT `--test`
// isolation runs the test FILE in a child process of the runner the launcher
// returns, so `process.pid` inside the fixture file is NOT the returned child's
// pid (the default returned child differs from the fixture file's own pid, because the
// fixture file runs in an isolated child). Cells that need the
// ONE returned child to own READY/TERM/GO therefore prepend Node's existing
// `--test-isolation=none` flag HERE, in the fixture only. Production arguments,
// the launcher's default isolation and every production option are untouched;
// natural/control/wrapped-body cells keep the default (`directControl: false`).
//
// `controlledFiles` names the EXACT absolute program paths THIS driver just wrote
// whose generated program owns an extra-stdio control channel (fd 3). It is an
// explicit allow-list of this driver's own files, never a command-path probe: a
// spawn whose last argv value is not in the set is handed to production with the
// caller's own options object, untouched (no extra pipes, no carrier reader). For a
// matched spawn the caller's own stdio0..2 are preserved EXACTLY and the two owned
// pipes are APPENDED; a stdio declaration this fixture cannot extend safely is
// REFUSED (thrown, never truncated or clobbered). Controlled files are
// `node --test` file programs -- deliberately NOT the carrier's marker-bearing
// `node -e` form -- so `prepareSpawn` is not used and no fake marker command is
// constructed here.
//
// ONE session per driver (`observed.controls`, also returned), attached to the
// actual child the moment it exists: before this fixture's own native close
// observers and before the child is handed to production.
function l2ControlledStdio(stdio) {
  // The caller's own first three entries, or null when this fixture must not rewrite it. Only the
  // three-entry forms the launcher itself uses are supported: `undefined` (Node's default), a bare
  // mode string, or an array of EXACTLY three entries. In particular an array that already carries
  // extra ipc/fd entries is never truncated and never overwritten.
  if (stdio === undefined) return ['pipe', 'pipe', 'pipe'];
  if (typeof stdio === 'string') return [stdio, stdio, stdio];
  if (Array.isArray(stdio) && stdio.length === 3) return stdio.slice(0, 3);
  return null;
}
function l2DescribeStdio(stdio) {
  return Array.isArray(stdio) ? `array(length=${stdio.length})` : typeof stdio;
}
function l2ObservedSpawn({ directControl = false, controlledFiles = [] } = {}) {
  // A controlled program needs the RETURNED child to be the process that owns fd 3, which is exactly
  // what `directControl` buys; asking for one without the other is a fixture error, not a silent
  // fallback to default isolation.
  if (controlledFiles.length > 0 && !directControl) {
    throw new Error('l2ObservedSpawn: controlledFiles requires directControl:true (the returned child must own its control fd)');
  }
  const controlled = new Set(controlledFiles);
  const controls = createNativeControlSession();
  const observed = {
    directControl, controlledFiles: [...controlled], controls,
    spawns: 0, children: [], closeEvents: [], closeTasks: [], closed: false, refusedStdio: [],
  };
  return {
    observed,
    controls,
    spawnImpl(command, args, options) {
      const lastArg = Array.isArray(args) && args.length > 0 ? args[args.length - 1] : null;
      const isControlled = controlled.size > 0 && lastArg !== null && controlled.has(lastArg);
      let spawnOptions = options;
      if (isControlled) {
        const declared = options ? options.stdio : undefined;
        const stdio = l2ControlledStdio(declared);
        if (!stdio) {
          observed.refusedStdio.push({ command, file: lastArg, stdio: l2DescribeStdio(declared) });
          throw new Error(`l2ObservedSpawn: refusing to rewrite an unsupported stdio shape (${l2DescribeStdio(declared)}) `
            + 'for a controlled native file program; declare undefined, a mode string, or exactly three entries');
        }
        spawnOptions = { ...(options || {}), stdio: [...stdio, 'pipe', 'pipe'] };
      }
      const spawnArgs = directControl ? ['--test-isolation=none', ...args] : args;
      const child = spawn(command, spawnArgs, spawnOptions);
      // Attached FIRST: the carrier's own readers exist before the launcher's fence is installed on the
      // same child and before its extra stdio is joined by the native ChildProcess close below.
      if (isControlled) controls.attach(child);
      observed.spawns += 1;
      observed.children.push(child);
      observed.closeTasks.push(new Promise((resolve) => {
        child.once('close', (code, signal) => {
          observed.closed = true;
          observed.closeEvents.push({ pid: child.pid, code, signal });
          resolve({ pid: child.pid, code, signal });
        });
      }));
      return child;
    },
  };
}
// Join EVERY actual child this fixture started. Bounded and LOUD: a close that
// never arrives throws out of here, so the caller records it as a failed
// teardown instead of deleting the world as if the child had really retired.
async function l2JoinActualChildren(observed, label) {
  for (let index = 0; index < observed.closeTasks.length; index += 1) {
    const state = { done: false };
    observed.closeTasks[index].then(() => { state.done = true; }, () => { state.done = true; });
    await waitFor(() => state.done, { intervalMs: 10, label: `${label} actual child #${index + 1} close` });
  }
  // Strict drained observation, AFTER every actual child is positively joined: the native
  // ChildProcess close above already joined its extra stdio, so this is a pure read of observed facts
  // (every attached channel reported its OWN close, no protocol error) -- it waits for nothing, closes
  // nothing and claims no death. An unjoined/undrained control channel is reported as a failed join,
  // never swallowed.
  observed.controls.assertDrained();
}
// Join the launcher's own returned promise (the receipt OR its rejection) with a
// bound, so a hung attempt is reported rather than silently replacing the reason.
async function l2JoinPendingAttempt(outcome, pending, label) {
  await waitFor(() => outcome.settled, { intervalMs: 10, label: `${label} attempt settlement` });
  await pending.catch(() => { /* observed through `outcome` */ });
}
// Run one synchronous proof step, RECORDING its failure instead of unwinding, so
// a cell can always complete its own join/heal/retry/accounting proof first.
function l2Step(problems, label, fn) {
  try { fn(); } catch (error) { problems.push(`${label}: ${error.message}`); }
}
// Bounded passive stdout retention for the diagnostic sink below, in characters.
const L2_DIAGNOSTIC_TAIL_CHARS = 2048;
// The ONE fixed prefix of the single fd-2 diagnostic line this file emits.
const L2_FAILURE_DIAGNOSTIC_PREFIX = '[l2-failure-diagnostic]';
// TEST-ONLY PASSIVE DIAGNOSTIC SINK. It writes exactly ONE stderr line -- a fixed
// prefix plus a JSON object of PRIMITIVE observed facts -- so a red cell records
// what really happened instead of the reason being inferred from a bare waitFor
// timeout. Nothing here selects an outcome: it never retries, heals, kills, writes
// a control/GO/READY/TERM file, changes generated child code or stdio, alters a
// deadline, releases an owner, or touches an assertion. Every caller invokes it
// inside a `catch`, immediately BEFORE its own existing cleanup, and then rethrows
// the EXACT original error -- which is always the failure that wins.
//
// The inputs are only the calling cell's own PRIVATE controlled fixtures, and only
// in scalar form: no env, argv, descriptor, receipt/result object, child object or
// arbitrary stderr dump is ever serialized. Every file is reported as a
// path.basename EXISTS boolean (never by content, never in full); child facts are
// pid/exitCode/signalCode/liveness and this file's own recorded close events; an
// earlier TAP record is reduced to name/ok/skip; `facts` keeps only primitives; the
// only free text is the caller's bounded retention of its OWN controlled child's
// stdout (<= L2_DIAGNOSTIC_TAIL_CHARS).
//
// `fs.writeSync(2, ...)` is deliberate: it is synchronous and forwards to the real
// fd-2 path even while this file's own stdout/stderr interceptor is installed, and
// the whole body is best-effort, so a faulting or replaced fd-2 sink can never
// replace the caller's original error.
function l2EmitFailureDiagnostic({
  label, files = [], children = [], closeEvents = [], earlier = null, facts = null, tails = [],
} = {}) {
  try {
    const asInt = (value) => (Number.isInteger(value) ? value : null);
    const asText = (value) => (typeof value === 'string' ? value : null);
    const asBool = (value) => (typeof value === 'boolean' ? value : null);
    const primitiveFacts = (source) => {
      if (!source || typeof source !== 'object') return null;
      const reduced = {};
      for (const [key, value] of Object.entries(source)) {
        if (value === null || typeof value === 'boolean' || typeof value === 'string') reduced[key] = value;
        else if (typeof value === 'number' && Number.isFinite(value)) reduced[key] = value;
      }
      return reduced;
    };
    const reported = {
      label: typeof label === 'string' ? label : String(label),
      files: Object.fromEntries((Array.isArray(files) ? files : [])
        .filter((file) => typeof file === 'string')
        .map((file) => [path.basename(file), fs.existsSync(file) === true])),
      children: (Array.isArray(children) ? children : []).map((child) => ({
        pid: asInt(child && child.pid),
        exitCode: asInt(child && child.exitCode),
        signalCode: asText(child && child.signalCode),
        live: child ? (child.exitCode === null && child.signalCode === null) : null,
      })),
      closeEvents: (Array.isArray(closeEvents) ? closeEvents : []).map((event) => ({
        pid: asInt(event && event.pid),
        code: asInt(event && event.code),
        signal: asText(event && event.signal),
      })),
      earlier: earlier
        ? { name: asText(earlier.name), ok: asBool(earlier.ok), skip: asText(earlier.skip) }
        : null,
      facts: primitiveFacts(facts),
      tails: (Array.isArray(tails) ? tails : []).map((tail) => ({
        name: tail && typeof tail.name === 'string' ? tail.name : null,
        text: tail && typeof tail.text === 'string' ? tail.text.slice(-L2_DIAGNOSTIC_TAIL_CHARS) : '',
      })),
    };
    fs.writeSync(2, `${L2_FAILURE_DIAGNOSTIC_PREFIX} ${JSON.stringify(reported)}\n`);
  } catch {
    /* expected: diagnostic sink unavailable, the caller's original failure wins */
  }
}
// A real `node --test` child that holds its own lifetime open until the private
// GO control exists. Its control channel is the owned extra-stdio pipe (fd 3) from
// tests/helpers/native-control-pipes.js -- never fs.watch/fs.watchFile, a timer, a
// poll or a GO-existence fallback: the generated program's `watchControl` writes its
// `wait` registration frame and only THEN publishes READY, so a GO published
// anywhere in this child's lifetime is either already latched for replay or
// delivered to a live registrant -- never missed. Its SIGTERM handler is installed
// BEFORE READY too, so a termination that lands right after READY is acknowledged by
// a live handler. The PID READY bytes are published at the SAME point, with the same
// temp-write-then-rename atomic pattern, so an existence check never reads a partial
// PID.
function l2FenceChildSource({ goFile, readyFile, termFile }) {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const test = require('node:test');",
    `const goFile = ${JSON.stringify(goFile)};`,
    `const readyFile = ${JSON.stringify(readyFile)};`,
    `const termFile = ${JSON.stringify(termFile)};`,
    controlSource(3),
    "process.on('SIGTERM', () => { try { fs.writeFileSync(termFile, 'TERM'); } catch { /* acknowledgement only */ } });",
    "test('l2 fence child holds its window until the GO control exists', async () => {",
    // Existence is the parent's READY signal: publish only after the PID bytes are complete.
    '  const readyTemp = readyFile + ".tmp";',
    // The registration frame is written BEFORE onReady runs, so READY means "my control channel is
    // prepared", never a guess about operating-system watcher state.
    '  await new Promise((resolve) => watchControl(goFile, resolve, () => {',
    '    fs.writeFileSync(readyTemp, String(process.pid));',
    '    fs.renameSync(readyTemp, readyFile);',
    '  }));',
    '});',
    '',
  ].join('\n');
}
// One private world per cell, removed by the cell itself even when its first
// assertion fails. Every path is under os.tmpdir().
function l2FenceWorld(prefix) {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const runRoot = path.join(world, 'run');
  fs.mkdirSync(runRoot);
  const control = {
    go: path.join(world, 'GO'),
    ready: path.join(world, 'READY'),
    term: path.join(world, 'TERM_SEEN'),
  };
  const child = writeFixture(world, 'l2-fence-child.test.js', l2FenceChildSource({
    goFile: control.go, readyFile: control.ready, termFile: control.term,
  }));
  return { world, runRoot, control, child };
}
function l2AttemptOptions({ rootDir, runRoot, file, ...extra }) {
  return {
    project: 'ctm', rootDir, runRoot, outputRoot: runRoot, lane: 'integration', mode: 'development',
    fileSpec: { file, resources: ['pure'] }, attempt: 1,
    fileTimeoutMs: 600_000, processTimeoutMs: 600_250,
    baseEnv: { PATH: process.env.PATH }, quarantineIndex: null, signal: null,
    suiteId: `l2-launcher-fence-${crypto.randomBytes(4).toString('hex')}`,
    ...extra,
  };
}
// A world whose child really completes on its own: no GO control, no escalation
// -- the plainest possible proof that the release follows the child's own close.
function l2NaturalChildWorld(prefix) {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const runRoot = path.join(world, 'run');
  fs.mkdirSync(runRoot);
  const child = writeFixture(world, 'l2-fence-natural.test.js', "require('node:test')('l2 native body', () => {});\n");
  return { world, runRoot, child };
}
// Settle the attempt WITHOUT ever leaving an unhandled rejection behind, and let
// the caller observe what the independent observers said at that instant.
function l2ObserveAttempt(promise) {
  const outcome = { settled: false, receipt: null, error: null };
  const pending = promise.then(
    (receipt) => { outcome.settled = true; outcome.receipt = receipt; return receipt; },
    (error) => { outcome.settled = true; outcome.error = error; throw error; },
  );
  pending.catch(() => { /* observed through `outcome` */ });
  return { outcome, pending };
}
test('L2 launcher fence: the attempt owns its actual child through native close before any lease release', async () => {
  const { world, runRoot, child } = l2NaturalChildWorld('l2-launcher-fence-close-');
  const { broker, state } = l2CompleteBroker();
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  const { spawnImpl, observed } = l2ObservedSpawn();
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  // The FIRST requested raw release is refused: a real negative receipt that must
  // keep the claim (and its accounting) retryable instead of silently completing.
  state.behaviorFor = (releaseCalls) => (releaseCalls === 1 ? 'refuse' : 'success');
  const witness = [];
  state.onRelease = () => witness.push({ releaseCalls: state.releaseCalls, closed: observed.closed, held: broker.held() });
  const launcher = new TestProcessLauncher({ scheduler, registry, spawnImpl, heartbeatIntervalMs: 5 });
  const problems = [];
  try {
    const receipt = await launcher._runAttempt(l2AttemptOptions({ rootDir: world, runRoot, file: child }));
    // Read the REAL artifact text here, while the world still exists.
    const nativeOutput = receipt.outputPath && fs.existsSync(receipt.outputPath)
      ? fs.readFileSync(receipt.outputPath, 'utf8')
      : '';
    l2Step(problems, 'native close ordering', () => {
      // Exactly one actual child, and it reached its real native close.
      assert.equal(observed.spawns, 1, 'the attempt owns exactly one actual child');
      assert.equal(observed.closed, true, 'the actual child reached its real native close');
      assert.equal(observed.closeEvents.length, 1);
      assert.equal(observed.closeEvents[0].pid, observed.children[0].pid);
      // Every release attempt is observed only after that close.
      assert.equal(witness.length, 1, 'the normal path requests exactly one release');
      assert.equal(witness[0].closed, true, 'the requested release must be observed only after the real close');
      assert.equal(witness[0].held, 1, 'the broker still owns the refused claim at release time');
      // The negative receipt is the scheduler's existing negative shape...
      assert.equal(receipt.cleanup.terminal, true);
      assert.equal(receipt.cleanup.ok, false);
      assert.equal(receipt.cleanup.lease.ok, false);
      assert.equal(receipt.cleanup.lease.retryable, true);
      assert.equal(typeof receipt.cleanup.lease.leaseId, 'string');
      // ...and the completed native row survives it in full.
      assert.equal(receipt.verdict, 'PASS');
      assert.equal(receipt.exitCode, 0);
      assert.match(nativeOutput, /^# tests 1$/m);
      assert.equal(registry.snapshot().children.length, 1);
      assert.equal(registry.snapshot().children[0].state, 'finished');
      assert.equal(receipt.brokerSlots, 1, 'brokerSlots is the broker\'s own live held count, never a fabricated 0');
      assert.equal(broker.held(), 1, 'the refused claim is still held');
    });
  } catch (error) {
    problems.push(`the attempt must return a receipt, not throw: ${error.message}`);
  }
  // Teardown order is part of the proof: join the RETURNED actual child FIRST,
  // only then heal the deliberate refusal and retry -- and prove the accounting is
  // empty here, not only on the normal path.
  let joined = true;
  try {
    await l2JoinActualChildren(observed, 'L2 fence close');
  } catch (error) {
    joined = false;
    problems.push(error.message);
  }
  if (!joined) throw new Error(`${problems.join(' | ')}; world retained at ${world}`);
  state.behaviorFor = null;
  state.behavior = 'success';
  try {
    const summary = scheduler.retryFailedReleases();
    l2Step(problems, 'recovery retry', () => {
      assert.equal(summary.ok, true);
      assert.deepEqual(summary.pending, []);
      assert.equal(witness.length, 2, 'exactly one retry, on the same claim');
      assert.deepEqual(witness.map((row) => row.closed), [true, true], 'every release attempt is after the real close');
    });
  } catch (error) {
    problems.push(`the recovery retry must not throw: ${error.message}`);
  }
  l2Step(problems, 'teardown accounting', () => {
    assert.equal(broker.held(), 0, 'teardown: the host claim is back');
    assert.deepEqual(scheduler.snapshot().active, []);
    assert.equal(scheduler.snapshot().queued.length, 0);
    assert.equal(scheduler.snapshot().failedReleases, undefined, 'teardown: no release debt may stay pending');
    assert.equal(observed.spawns, 1, 'teardown: recovery never starts another child');
  });
  if (joined) fs.rmSync(world, { recursive: true, force: true });
  else problems.push(`world preserved for inspection at ${world}`);
  if (problems.length) throw new Error(problems.join(' | '));
});
// Acceptance cell 2: a post-spawn STARTUP callout failure (a frozen
// markSpawned error, or a frozen onStarted error) must keep the attempt on its
// live child until the real close. Each awaited cell is separate, so one RED can
// never hide the other.
test('L2 launcher fence: a frozen startup-callout failure keeps the attempt on its live child until real close', async (t) => {
  async function runStartupCalloutFault({ fault, frozenError }) {
    const { world, runRoot, control, child } = l2FenceWorld(`l2-launcher-fence-${fault}-`);
    const { broker, state } = l2CompleteBroker();
    // directControl: this cell needs the ONE returned child to own its own GO
    // control and signal disposition (fixture-only; production args untouched), and
    // controlledFiles names exactly this cell's own generated program, so only that
    // child gets the owned extra pipes.
    const { spawnImpl, observed, controls } = l2ObservedSpawn({ directControl: true, controlledFiles: [child] });
    const realRegistry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
    // The registry is REAL (or a narrow wrapper around the real one whose ONLY
    // fault is the named callout), so the failure under test is the callout fault
    // and never a missing registry method.
    const registry = fault === 'mark'
      ? {
        register: (...args) => realRegistry.register(...args),
        markSpawned: () => { throw frozenError; },
        finish: (...args) => realRegistry.finish(...args),
        heartbeat: (...args) => realRegistry.heartbeat(...args),
        recordExit: (...args) => realRegistry.recordExit(...args),
        snapshot: () => realRegistry.snapshot(),
      }
      : realRegistry;
    const witness = [];
    state.onRelease = () => witness.push({ closed: observed.closed });
    const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
    const launcher = new TestProcessLauncher({ scheduler, registry, spawnImpl, heartbeatIntervalMs: 5 });
    const { outcome, pending } = l2ObserveAttempt(launcher._runAttempt(l2AttemptOptions({
      rootDir: world, runRoot, file: child,
      ...(fault === 'onStarted' ? { onStarted: () => { throw frozenError; } } : {}),
    })));
    const problems = [];
    try {
      // NO READY gate here: the correct source may terminate the child before Node
      // has even booted the test file, so reaching READY is not a precondition.
      await waitFor(() => outcome.settled || observed.closed, { intervalMs: 10, label: `L2 fence ${fault} settle-or-close` });
      // The ONLY causal failure: the attempt (or its cleanup) finished while its
      // actual child was still alive. A close that WINS this race while the receipt
      // is still being assembled is legitimate and must not fail the cell.
      if (outcome.settled && !observed.closed) problems.push('the attempt finished while its actual child was still alive');
    } catch (error) {
      problems.push(error.message);
    }
    // Teardown ALWAYS, and in this order: open the private GO control, join the
    // actual child's OWN close promise, join the launcher's pending attempt, heal,
    // retry both real collections, prove the accounting is empty -- and only then
    // remove the world. A failed join is reported, never swallowed.
    let joined = true;
    // The ORIGINAL bytes ('1'), at the original point, through the owned control.
    try { controls.signal(control.go, '1'); } catch (error) { joined = false; problems.push(`GO control: ${error.message}`); }
    try { await l2JoinActualChildren(observed, `L2 fence ${fault}`); } catch (error) { joined = false; problems.push(error.message); }
    try { await l2JoinPendingAttempt(outcome, pending, `L2 fence ${fault}`); } catch (error) { joined = false; problems.push(error.message); }
    if (!joined) throw new Error(`${problems.join(' | ')}; world retained at ${world}`);
    try { scheduler.retryFailedReleases(); scheduler.retryFailedAdmissions(); } catch (error) { problems.push(`recovery retry threw: ${error.message}`); }
    l2Step(problems, 'teardown accounting', () => {
      assert.equal(broker.held(), 0, 'teardown: the host claim is back');
      assert.deepEqual(scheduler.snapshot().active, []);
      assert.equal(scheduler.snapshot().queued.length, 0);
      assert.equal(scheduler.snapshot().failedReleases, undefined, 'teardown: no release debt may stay pending');
    });
    if (joined) fs.rmSync(world, { recursive: true, force: true });
    else problems.push(`world preserved for inspection at ${world}`);
    if (problems.length) throw new Error(`${fault}: ${problems.join(' | ')}`);
    // Positive facts only. No termSeen assertion: the correct source is allowed to
    // terminate the child before the fixture ever reaches READY.
    assert.ok(outcome.receipt, `${fault}: the caught startup failure is a receipt, never an escape`);
    assert.equal(outcome.error, null, `${fault}: the caught startup failure stays a receipt, never an escape`);
    assert.equal(outcome.receipt.spawnErrorCode, frozenError.code, `${fault}: the caught error keeps its own code in the receipt`);
    assert.equal(witness.length, 1, `${fault}: the release is requested exactly once`);
    assert.equal(witness[0].closed, true, `${fault}: the release is observed after the real native close`);
    assert.equal(observed.spawns, 1, `${fault}: exactly one actual child`);
    assert.equal(observed.closeEvents.length, 1, `${fault}: exactly one real close`);
    assert.equal(realRegistry.snapshot().children.length, 1, `${fault}: the real registry saw the one child`);
  }

  await t.test('L2 launcher fence: a frozen markSpawned failure keeps the attempt on its live child until real close', async () => {
    await runStartupCalloutFault({
      fault: 'mark',
      frozenError: Object.freeze(Object.assign(new Error('l2 frozen markSpawned failure'), { code: 'L2_MARK_SPAWNED_FROZEN' })),
    });
  });
  await t.test('L2 launcher fence: a frozen onStarted failure keeps the attempt on its live child until real close', async () => {
    await runStartupCalloutFault({
      fault: 'onStarted',
      frozenError: Object.freeze(Object.assign(new Error('l2 frozen onStarted failure'), { code: 'L2_ON_STARTED_FROZEN' })),
    });
  });
});
// Acceptance cell 3: a controlled `error` event on the REAL child, emitted
// AFTER the child wrote READY and while it is still waiting for GO, records a
// failure but must NOT satisfy the close fence. The fence below is a MECHANISM
// fence, not an absence-by-sleep: the existing onHeartbeat callback records a
// post-error heartbeat only after this parent really emitted the error, and the
// test waits for (release observed) OR (post-error heartbeat).
test('L2 launcher fence: a native error after READY never satisfies the close fence', async () => {
  const { world, runRoot, control, child } = l2FenceWorld('l2-launcher-fence-error-');
  const { broker, state } = l2CompleteBroker();
  // directControl: the returned child owns READY, its SIGTERM handler and the GO
  // control (fixture-only; production args and the default isolation untouched);
  // controlledFiles names exactly this cell's own generated program.
  const nativeSpawn = l2ObservedSpawn({ directControl: true, controlledFiles: [child] });
  const { observed, controls } = nativeSpawn;
  // This cell isolates error-versus-close ownership, not output transport. Ignore its output so
  // opening GO on the broken pre-fix path cannot feed an already-closed output spool and arm a
  // late termination timer. Other native cells retain ordinary pipes and verify persisted TAP.
  const spawnImpl = (command, args, options) => nativeSpawn.spawnImpl(command, args, {
    ...options, stdio: ['ignore', 'ignore', 'ignore'],
  });
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  let injectedError = false;
  let heartbeatAfterError = false;
  const witness = [];
  state.onRelease = () => witness.push({ closed: observed.closed, heartbeatAfterError });
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  const launcher = new TestProcessLauncher({
    scheduler, registry, spawnImpl, heartbeatIntervalMs: 5,
    onHeartbeat() { if (injectedError) heartbeatAfterError = true; },
  });
  const { outcome, pending } = l2ObserveAttempt(launcher._runAttempt(l2AttemptOptions({ rootDir: world, runRoot, file: child })));
  const problems = [];
  try {
    await waitFor(() => fs.existsSync(control.ready), { intervalMs: 10, label: 'L2 fence error child READY' });
    const live = observed.children[0];
    assert.equal(fs.readFileSync(control.ready, 'utf8'), String(live.pid), 'READY belongs to the one actual child');
    injectedError = true;
    // A real 'error' event on the real, still-running child -- never a synthetic
    // 'close' on a live child.
    live.emit('error', Object.freeze(Object.assign(new Error('l2 controlled native error event'), { code: 'L2_NATIVE_ERROR_EVENT' })));
    // Error is nonterminal: the attempt must keep observing later errors until real close,
    // while preserving the first failure fact. Catch the injected emission locally so a broken
    // one-shot observer produces a fixture assertion, not an unhandled crash or orphan child.
    let secondErrorEscaped = false;
    try {
      live.emit('error', Object.freeze(Object.assign(new Error('l2 second controlled native error event'), { code: 'L2_NATIVE_ERROR_EVENT_SECOND' })));
    } catch {
      secondErrorEscaped = true;
    }
    if (secondErrorEscaped) problems.push('the nonterminal error observer was detached before real close');
    await waitFor(() => witness.length > 0 || heartbeatAfterError, { intervalMs: 10, label: 'L2 fence release-or-heartbeat' });
    if (witness.length !== 0) problems.push(`a recorded error event released the lease early (releases observed: ${witness.length}, child closed: ${observed.closed})`);
    if (!heartbeatAfterError) problems.push('the attempt stopped supervising the live child after a recorded error');
    if (observed.closed) problems.push('the child was already closed, so this cell would prove nothing');
  } catch (error) {
    problems.push(error.message);
  }
  // Teardown ALWAYS, and in this order: open GO, join the actual child's OWN close
  // promise, join the pending attempt, heal, retry both real collections, prove the
  // accounting is empty -- and only then remove the world.
  let joined = true;
  // The ORIGINAL bytes ('1'), at the original point, through the owned control.
  try { controls.signal(control.go, '1'); } catch (error) { joined = false; problems.push(`GO control: ${error.message}`); }
  try {
    await l2JoinActualChildren(observed, 'L2 fence error');
  } catch (error) {
    joined = false;
    // PASSIVE facts, emitted BEFORE the next cleanup step (the pending-attempt join,
    // the recovery retries and this world's removal), so a failed positive join
    // records the actual child's own native state instead of being inferred. Nothing
    // here decides the cell: the same `problems.push` and the same retained world
    // follow, unchanged, and the original join error is what still fails it.
    l2EmitFailureDiagnostic({
      label: 'l2 fence error: actual-child close join',
      files: [control.go, control.ready, control.term],
      children: observed.children,
      closeEvents: observed.closeEvents,
      facts: {
        injectedError,
        heartbeatAfterError,
        witnessCount: witness.length,
        witnessClosedCount: witness.filter((entry) => entry.closed === true).length,
        spawns: observed.spawns,
        anyCloseObserved: observed.closed,
        outcomeSettled: outcome.settled,
        recordedErrorCode: outcome.receipt ? outcome.receipt.spawnErrorCode : null,
      },
    });
    problems.push(error.message);
  }
  try { await l2JoinPendingAttempt(outcome, pending, 'L2 fence error'); } catch (error) { joined = false; problems.push(error.message); }
  if (!joined) throw new Error(`${problems.join(' | ')}; world retained at ${world}`);
  try { scheduler.retryFailedReleases(); scheduler.retryFailedAdmissions(); } catch (error) { problems.push(`recovery retry threw: ${error.message}`); }
  l2Step(problems, 'teardown accounting', () => {
    assert.equal(broker.held(), 0, 'teardown: the host claim is back');
    assert.deepEqual(scheduler.snapshot().active, []);
    assert.equal(scheduler.snapshot().queued.length, 0);
    assert.equal(scheduler.snapshot().failedReleases, undefined, 'teardown: no release debt may stay pending');
  });
  if (joined) fs.rmSync(world, { recursive: true, force: true });
  else problems.push(`world preserved for inspection at ${world}`);
  if (problems.length) throw new Error(problems.join(' | '));
  // Positive fence: exactly one release, after the real close, observed after the
  // post-error heartbeat -- i.e. the fence was kept, and then really released.
  assert.equal(outcome.settled, true);
  assert.equal(outcome.receipt.spawnErrorCode, 'L2_NATIVE_ERROR_EVENT', 'the recorded error is the attempt\'s own fact');
  assert.equal(witness.length, 1, 'exactly one release, and only after the real close');
  assert.equal(witness[0].closed, true);
  assert.equal(witness[0].heartbeatAfterError, true, 'the release is observed after the post-error heartbeat, i.e. after a kept fence');
  assert.equal(observed.closeEvents.length, 1);
});
// Acceptance cell 4: abort is an ordering control, not a required terminal signal.
// The child is READY with GO still absent when the caller aborts. Node's own test runner may
// retire on the signal before our fixture handler needs escalation. Preserve that native outcome
// and prove actual close precedes release; never require SIGKILL or a wall-clock duration.
test('L2 launcher fence: an abort after READY keeps the lease until the real child closes', async () => {
  const { world, runRoot, control, child } = l2FenceWorld('l2-launcher-fence-abort-');
  const { broker, state } = l2CompleteBroker();
  // directControl: the returned child is the process that installs the SIGTERM
  // handler and writes READY, so the existing escalation really reaches it
  // (fixture-only; production args and the default isolation untouched);
  // controlledFiles names exactly this cell's own generated program.
  const nativeSpawn = l2ObservedSpawn({ directControl: true, controlledFiles: [child] });
  const { observed, controls } = nativeSpawn;
  let closedBeforeGo = false;
  const spawnImpl = (command, args, options) => {
    const actual = nativeSpawn.spawnImpl(command, args, options);
    actual.once('close', () => { closedBeforeGo = !fs.existsSync(control.go); });
    return actual;
  };
  const registry = new ChildProcessRegistry({ registryPath: path.join(runRoot, 'children.json') });
  let heartbeats = 0;
  const witness = [];
  state.onRelease = () => witness.push({ closed: observed.closed, termSeen: fs.existsSync(control.term), heartbeats });
  const controller = new AbortController();
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  const launcher = new TestProcessLauncher({
    scheduler, registry, spawnImpl, heartbeatIntervalMs: 5,
    onHeartbeat() { heartbeats += 1; },
  });
  const { outcome, pending } = l2ObserveAttempt(launcher._runAttempt(l2AttemptOptions({ rootDir: world, runRoot, file: child, signal: controller.signal })));
  const problems = [];
  try {
    await waitFor(() => fs.existsSync(control.ready), { intervalMs: 10, label: 'L2 fence abort child READY' });
    assert.equal(fs.readFileSync(control.ready, 'utf8'), String(observed.children[0].pid), 'READY belongs to the one actual child');
    // Abort with GO withheld; the existing termination policy owns the actual native outcome.
    controller.abort();
    await waitFor(() => outcome.settled, { intervalMs: 10, label: 'L2 fence abort settle' });
  } catch (error) {
    problems.push(error.message);
  }
  // Teardown ALWAYS, in this order: open GO, join the actual child's OWN close
  // promise, join the pending attempt, heal, retry both real collections, prove the
  // accounting is empty -- and only then remove the world.
  let joined = true;
  // The ORIGINAL bytes ('1'), at the original point, through the owned control.
  try { controls.signal(control.go, '1'); } catch (error) { joined = false; problems.push(`GO control: ${error.message}`); }
  try { await l2JoinActualChildren(observed, 'L2 fence abort'); } catch (error) { joined = false; problems.push(error.message); }
  try { await l2JoinPendingAttempt(outcome, pending, 'L2 fence abort'); } catch (error) { joined = false; problems.push(error.message); }
  if (!joined) throw new Error(`${problems.join(' | ')}; world retained at ${world}`);
  try { scheduler.retryFailedReleases(); scheduler.retryFailedAdmissions(); } catch (error) { problems.push(`recovery retry threw: ${error.message}`); }
  l2Step(problems, 'teardown accounting', () => {
    assert.equal(broker.held(), 0, 'teardown: the host claim is back');
    assert.deepEqual(scheduler.snapshot().active, []);
    assert.equal(scheduler.snapshot().queued.length, 0);
    assert.equal(scheduler.snapshot().failedReleases, undefined, 'teardown: no release debt may stay pending');
  });
  if (joined) fs.rmSync(world, { recursive: true, force: true });
  else problems.push(`world preserved for inspection at ${world}`);
  if (problems.length) throw new Error(problems.join(' | '));
  assert.ok(outcome.receipt, 'the aborted attempt still returns its receipt');
  assert.equal(outcome.error, null);
  assert.equal(outcome.receipt.cancelled, true);
  assert.equal(closedBeforeGo, true, 'the abort retired the actual child before teardown opened GO');
  assert.equal(outcome.receipt.exitCode, observed.closeEvents[0].code, 'the receipt preserves the actual native exit code');
  assert.equal(outcome.receipt.signal, observed.closeEvents[0].signal, 'the receipt preserves the actual native signal');
  assert.equal(witness.length, 1, 'exactly one release, requested by the normal path');
  assert.equal(witness[0].closed, true, 'the abort release is observed only after the real close');
  assert.equal(observed.spawns, 1);
  assert.equal(observed.closeEvents.length, 1);
});
