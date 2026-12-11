'use strict';
// @test-inputs: ../packages/ctm/tests-integration/browser-use-adapter.chromium.test.js ../packages/ctm/tests-integration/browser-auth-handoff.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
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
// The existing `_runAttempt` must OWN its actual returned child until that
// child's real native close, and every lease release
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
// ---------------------------------------------------------------------------
// L2-B2b suite qualification with ACTUAL native children: the successful-loan
// closure contract.
//
// Every cell below drives the REAL runSuite pipeline over REAL `node --test`
// children, a REAL TestResourceScheduler and an in-memory broker whose live
// `held()` is the only claim count used. The suite-level facts under test:
//   * a refused release of a COMPLETED native row notifies the suite promptly and
//     cancels a still-queued sibling admission instead of trapping it behind the
//     failed held claim;
//   * the origin row's native evidence (PASS or FAIL) survives its own cleanup
//     uncertainty, and cleanup uncertainty alone never becomes an assertion FAIL;
//   * after the join, the failed-release reconciliation runs on the same boundary,
//     so the retained claim is healed on the SAME handle and the host accounting
//     is positively drained before this fixture deletes its own world;
//   * a publication failure inside the rejected-operation partial branch can never
//     replace the genuine primary, claim a durable reference that does not exist,
//     or grant cache credit.
//
// Teardown ownership: each cell opens its controls, joins the EXACT real
// children it started, heals the deliberate refusal, retries the same handle,
// asserts local/broker accounting is empty and only then removes its private
// os.tmpdir() world. A cell that cannot prove the join preserves the world and
// fails visibly instead of deleting it.
// ---------------------------------------------------------------------------
const L2_SUITE_NO_ESCAPE = Symbol('L2 suite integration: runSuite returned without throwing');
const L2_SUITE_CLEANUP_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';
// The launcher's own default receipt path for the integration lane, so every cell
// reads the receipt that was really persisted instead of a path it invented.
const L2_SUITE_RESULT_RELATIVE_PATH = ['results', 'root-integration-result.json'];
function l2SuiteNativeWorld(prefix, { failing }) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const root = path.join(base, 'world');
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  // `orderFilesLongestFirst` falls back to alphabetical when no durations are
  // recorded, so the completing file's name must sort BEFORE the queued sibling:
  // the origin loan's own refusal is what has to reach the queued admission.
  const rel = failing ? 'tests-integration/a-native-fail.test.js' : 'tests-integration/a-native-pass.test.js';
  writeFixture(root, rel, failing
    ? "require('node:test')('l2 native failing identity', () => { require('node:assert/strict').fail('l2 native suite failure'); });\n"
    : "require('node:test')('l2 native passing identity', () => {});\n");
  const queuedRel = 'tests-integration/b-queued-sibling.test.js';
  return { base, root, rel, queuedRel, resultPath: path.join(base, ...L2_SUITE_RESULT_RELATIVE_PATH) };
}
// `suiteId:bundle:<id>:a1` / `suiteId:<relFile>:a1` -> `bundle:<id>` / `<relFile>`.
// Deliberately REGEXP-FREE and deliberately LOUD: a label this fixture does not
// understand is a fixture error, never a silent miss.
function l2SuiteLabelOf(id) {
  const raw = String(id || '');
  const parts = raw.split(':');
  const attemptToken = parts.pop();
  // After the attempt token is removed, an ORDINARY id (`<suiteId>:<relFile>:a1`)
  // has exactly TWO parts and a bundle id (`<suiteId>:bundle:<bundleId>:a1`) has
  // THREE. Requiring three here rejected every ordinary id outright.
  if (parts.length < 2 || !/^a[0-9]+$/.test(String(attemptToken))) {
    throw new Error(`l2 suite fixture: unrecognized admission id ${JSON.stringify(raw)}`);
  }
  parts.shift();
  const label = parts.join(':');
  if (!label) throw new Error(`l2 suite fixture: empty admission label in ${JSON.stringify(raw)}`);
  return label;
}
// The attempt index carried by the launcher's OWN admission id
// (`<suiteId>:<label>:a<attempt>` -- tools/test-process-launcher.js:1324). Derived from
// the id for the same reason the label is: one file admits the SAME label once per
// attempt, so a fixture that guessed the attempt would silently assert an attempt-2
// fact against an attempt-1 admission.
function l2SuiteAttemptOf(id) {
  const raw = String(id || '');
  const parts = raw.split(':');
  const attemptToken = parts.pop();
  if (!/^a[0-9]+$/.test(String(attemptToken))) {
    throw new Error(`l2 suite fixture: admission id without an attempt token ${JSON.stringify(raw)}`);
  }
  return Number(String(attemptToken).slice(1));
}
// A thin façade over the REAL scheduler. It records, per actual admission, what
// really happened, and it owns ONE linked AbortController per admission:
//
//   * the signal handed to the REAL scheduler is `AbortSignal.any([suiteSignal,
//     fixtureController.signal])`, so a diagnostic bound can still cancel a real
//     queued acquisition instead of orphaning it;
//   * a granted handle is NEVER discarded -- the record keeps its lease, and a
//     fixture-timeout record is reported as `cancelOrigin: 'fixture'`, which is
//     exactly the fact a cell asserts against (`cancelOrigin === 'source'`), never
//     the bound itself;
//   * every linkage listener is removed once that admission settles.
//
// The bound is a fixture anti-stall measure, never an assertion about how fast
// real work is.
function l2SuiteBoundedScheduler(real, { onAcquire, boundMs = 15_000, broker = null } = {}) {
  const ops = [];
  const admissions = [];
  const grantedLeases = [];
  const pendingControls = new Set();
  // Sticky: a LATE request (one issued after the fixture already cancelled, e.g. a
  // tail drain that started while the join was in flight) is cancelled on arrival
  // too, so no real acquisition can outlive this fixture's teardown.
  let fixtureCancelled = false;
  return {
    ops,
    admissions,
    grantedLeases,
    // Kept so the launcher's own `brokerSlots` evidence stays the broker's REAL live
    // held count through this façade, instead of degrading to null.
    slotBroker: broker || null,
    // G3 #4: an INDEPENDENT fixture cancellation, so a diagnostic escape can retire
    // every wait this fixture owns instead of leaving a real queued acquisition (or a
    // late request) trapped behind a source that never notified its owner.
    cancelAll() {
      fixtureCancelled = true;
      for (const entry of pendingControls) {
        entry.record.fixtureCancelled = true;
        ops.push(`fixture-bound-cancelled:${entry.record.label}`);
        entry.controller.abort(Object.assign(new Error(`l2 fixture teardown cancellation for ${entry.record.label}`), { code: 'L2_QUEUED_ADMISSION_ESCAPE' }));
      }
    },
    // Bounded: proves every real admission this fixture observed has settled (a
    // granted handle included) before any recovery or world removal.
    async joinAll({ timeoutMs = 15_000 } = {}) {
      await waitFor(() => admissions.every((entry) => entry.settled), {
        timeoutMs, intervalMs: 25, label: 'l2 fixture: every real admission settled',
      });
    },
    acquire(request = {}) {
      const requestId = String(request?.id || '');
      const label = l2SuiteLabelOf(requestId);
      const suiteSignal = request?.signal || null;
      const record = {
        // The FULL admission identity, not just its label: attempt 1 of a file is
        // GRANTED and attempt 2 of the same file queues (and is then canceled by the
        // suite). A label-only lookup returns the FIRST of the two and quietly turns
        // an attempt-2 assertion into an assertion about the attempt-1 grant.
        id: requestId,
        attempt: l2SuiteAttemptOf(requestId),
        label, granted: false, rejected: false, error: null, lease: null, released: false,
        suiteAborted: false, fixtureCancelled: false, cancelOrigin: null, settled: false,
      };
      admissions.push(record);
      ops.push(`acquire:${label}`);
      const fixtureController = new AbortController();
      const onSuiteAbort = () => { record.suiteAborted = true; };
      suiteSignal?.addEventListener('abort', onSuiteAbort, { once: true });
      const linked = suiteSignal ? AbortSignal.any([suiteSignal, fixtureController.signal]) : fixtureController.signal;
      if (fixtureCancelled) {
        record.fixtureCancelled = true;
        ops.push(`fixture-bound-cancelled:${label}`);
        fixtureController.abort(Object.assign(new Error(`l2 fixture teardown cancellation for ${label}`), { code: 'L2_QUEUED_ADMISSION_ESCAPE' }));
      }
      const steered = typeof onAcquire === 'function' ? onAcquire({ request, label, ops, record }) : null;
      if (steered) {
        suiteSignal?.removeEventListener('abort', onSuiteAbort);
        record.settled = true;
        return steered;
      }
      const recordControl = { record, controller: fixtureController };
      pendingControls.add(recordControl);
      const settled = real.acquire({ ...request, signal: linked });
      return new Promise((resolve, reject) => {
        let done = false;
        const finish = () => {
          done = true;
          record.settled = true;
          pendingControls.delete(recordControl);
          suiteSignal?.removeEventListener('abort', onSuiteAbort);
        };
        settled.then((lease) => {
          if (done) return;
          record.granted = true;
          record.cancelOrigin = record.suiteAborted ? 'source' : (record.fixtureCancelled ? 'fixture' : null);
          // G3 #3: `released` may become true ONLY for a literal `ok === true`
          // receipt from the REAL scheduler. A refusal, a throw or an unreadable
          // receipt stays outstanding -- including a LATE grant.
          const rawRelease = lease.release;
          record.lease = {
            ...lease,
            release: () => {
              const receipt = rawRelease.call(lease);
              record.released = Boolean(receipt && typeof receipt === 'object' && receipt.ok === true);
              return receipt;
            },
          };
          grantedLeases.push({ record, raw: lease });
          finish();
          resolve(record.lease);
        }, (error) => {
          if (done) return;
          record.rejected = true;
          record.error = error;
          record.cancelOrigin = record.suiteAborted ? 'source' : (record.fixtureCancelled ? 'fixture' : null);
          finish();
          reject(error);
        });
        waitFor(() => done, { timeoutMs: boundMs, intervalMs: 25, label: `${label} admission settlement` }).then(
          () => { /* settled first: nothing to cancel */ },
          () => {
            if (done) return;
            // Cancel the FIXTURE's own linked signal; the real acquisition is then
            // observed below rather than discarded, and `cancelOrigin` records that
            // this cancellation was the fixture's, not the suite's.
            record.fixtureCancelled = true;
            ops.push(`fixture-bound-cancelled:${label}`);
            fixtureController.abort(Object.assign(new Error(`l2 fixture admission bound for ${label}`), { code: 'L2_QUEUED_ADMISSION_ESCAPE' }));
          },
        );
      });
    },
    snapshot: () => real.snapshot(),
    inFlightCount: () => real.inFlightCount(),
    retryFailedAdmissions: () => (typeof real.retryFailedAdmissions === 'function' ? real.retryFailedAdmissions() : { ok: true, pending: [] }),
    retryFailedReleases: () => real.retryFailedReleases(),
  };
}
// C5: one fixture-owned teardown for every native cell. Order is the contract --
// open controls, join ALL tracked real children and the suite task, heal the
// deliberate fault on its SAME handle, prove the accounting, and only THEN remove
// the private world. An unproven join or a non-empty accounting keeps the world and
// fails loudly instead of deleting evidence. Idempotent, and registered
// immediately, so an early setup/parse failure follows the same order.
function l2SuiteNativeFixture(t, prefix) {
  const fixture = {
    prefix,
    disposed: false,
    problems: [],
    disposers: [],
    world: null,
    // G3 #4: an INDEPENDENT fixture cancellation, handed to the launcher through the
    // EXISTING runSuite `signal` option (no new production API), plus the tracked
    // suite promise -- registered the moment it is created, so disposal always joins
    // work admitted after any earlier child-list snapshot.
    controller: new AbortController(),
    pending: null,
    add(fn) { this.disposers.push(fn); },
    async dispose() {
      if (fixture.disposed) return;
      fixture.disposed = true;
      for (const fn of fixture.disposers.splice(0)) {
        try { await fn(); } catch (error) { fixture.problems.push(error.message); }
      }
      if (fixture.problems.length) {
        throw new Error(`l2 suite fixture teardown incomplete (${fixture.problems.join(' | ')}); world preserved at ${fixture.world}`);
      }
      // Removal happens ONLY here, i.e. only once every disposer (open controls,
      // join real children, heal the same handle, prove the accounting) really
      // succeeded. An unproven teardown above keeps this private world.
      if (fixture.world) fs.rmSync(fixture.world, { recursive: true, force: true });
    },
  };
  t.after(() => fixture.dispose());
  return fixture;
}
// G3 #4: positively join the TRACKED suite task with a bound. Returns whether the
// join was proven instead of throwing, so a cell can collect every join failure and
// still refuse to run any recovery.
async function l2JoinTrackedSuite(fixture, label) {
  if (!fixture.pending) return true; // nothing was ever started
  let settled = false;
  fixture.pending.then(() => { settled = true; }, () => { settled = true; });
  try {
    await waitFor(() => settled, { intervalMs: 25, label: `${label} tracked suite settlement` });
    return true;
  } catch {
    return false;
  }
}
// The shared native cell: file one genuinely completes (PASS or FAIL) and its own
// release is refused by the broker; file two is still queued for admission when the
// origin loan's refusal is observed, so the suite's OWN cleanup cancellation is the
// only thing that can retire it before the join.
async function l2RunNativeCleanupCell(t, prefix, { failing }) {
  const fixture = l2SuiteNativeFixture(t, prefix);
  const { base, root, rel, queuedRel, resultPath } = l2SuiteNativeWorld(prefix, { failing });
  fixture.world = base;
  const { broker, state } = l2CompleteBroker();
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  const bounded = l2SuiteBoundedScheduler(scheduler, { broker });
  const { spawnImpl, observed } = l2ObservedSpawn();
  const registry = new ChildProcessRegistry({ registryPath: path.join(root, 'run', 'children.json') });
  // The FIRST raw release of the completed row's claim is refused; every later
  // attempt on the SAME handle succeeds (this is the healing control, not a
  // permanent fault).
  let refusal = null;
  state.behaviorFor = (releaseCalls) => {
    if (!refusal) refusal = { releaseCalls, held: broker.held(), childClosed: observed.closed };
    return releaseCalls === 1 ? 'refuse' : 'success';
  };
  const records = [];
  const launcher = new TestProcessLauncher({
    scheduler: bounded,
    registry,
    spawnImpl,
    heartbeatIntervalMs: 10,
    resultCache: { lookup: () => null, record: (...args) => records.push(args) },
  });
  const cell = {
    base, root, rel, queuedRel, resultPath, ops: bounded.ops, admissions: bounded.admissions,
    grantedLeases: bounded.grantedLeases, observed, broker, scheduler, records,
    escaped: L2_SUITE_NO_ESCAPE, result: null, receipt: null, nativeOutput: '',
    refusal: null, recovery: null, joinProven: false,
  };
  // G3 #4 disposal order: restore the global seams and open every GO control, cancel
  // every fixture-owned wait (independent external signal + every per-admission
  // control), POSITIVELY join the tracked suite task AND every real child/admission,
  // and only then heal/recover the same handles and prove the accounting. An
  // unproven join aborts before any recovery and keeps the world.
  fixture.add(async () => {
    fixture.controller.abort(Object.assign(new Error('l2 fixture teardown'), { code: 'L2_FIXTURE_TEARDOWN' }));
    bounded.cancelAll();
    const joinProblems = [];
    if (!await l2JoinTrackedSuite(fixture, `L2 suite ${prefix}`)) joinProblems.push('the tracked suite task never settled');
    try { await l2JoinActualChildren(observed, `L2 suite ${prefix}`); } catch (error) { joinProblems.push(error.message); }
    try { await bounded.joinAll(); } catch (error) { joinProblems.push(error.message); }
    if (joinProblems.length) {
      throw new Error(`join unproven, recovery STOPPED (${joinProblems.join(' | ')})`);
    }
    cell.joinProven = true;
    // Heal the deliberate refusal and retry the exact retained claims.
    state.behaviorFor = null;
    state.behavior = 'success';
    cell.recovery = scheduler.retryFailedReleases();
    if (!cell.recovery || cell.recovery.ok !== true) {
      throw new Error(`teardown: the failed-release retry was not proven ok (${JSON.stringify(cell.recovery)})`);
    }
    // Never abandon a granted handle: release anything the suite did not (a literal
    // ok===true receipt is the only thing that marks one released).
    for (const row of bounded.grantedLeases) {
      if (row.record.released || !row.record.lease) continue;
      row.record.lease.release();
    }
    // Positively prove the host/owner accounting before the world is removed.
    if (broker.held() !== 0) throw new Error(`teardown: broker still holds ${broker.held()} claim(s)`);
    const snap = scheduler.snapshot();
    if (snap.active.length) throw new Error('teardown: scheduler still has active leases');
    if (snap.queued.length) throw new Error('teardown: scheduler still has queued requests');
    if (snap.failedReleases !== undefined) throw new Error('teardown: release debt remains pending');
  });
  const pending = launcher.runSuite({
      project: 'root',
      rootDir: root,
      runRoot: path.join(root, 'run'),
      lane: 'integration',
      mode: 'development',
      // The EXISTING runSuite signal option: this fixture's own cancellation, kept
      // distinguishable from the source's own cleanup cancellation.
      signal: fixture.controller.signal,
      files: [
        { file: rel, resources: ['pure'], attempts: 1, cache: { eligible: true, digest: 'a'.repeat(64) } },
        { file: queuedRel, resources: ['pure'], attempts: 1, cache: { eligible: true, digest: 'b'.repeat(64) } },
      ],
      baseEnv: inheritedProducerEnv(),
      tree: 'b'.repeat(40),
      artifactDigest: 'c'.repeat(64),
      resultPath,
      finalizeSuite: () => true,
    });
  // Registered the MOMENT it exists, so disposal joins whatever this run admits.
  fixture.pending = pending.then(() => {}, () => {});
  try {
    cell.result = await pending;
  } catch (error) {
    cell.escaped = error;
  }
  cell.refusal = refusal;
  // Read the native artifacts while the world still exists; the join/accounting is
  // then proven before the world is removed.
  cell.receipt = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : null;
  cell.nativeOutput = l2SuiteNativeOutput(cell.result);
  await fixture.dispose();
  return cell;
}
function l2SuiteNativeOutput(result) {
  const attempt = result && result.tests && result.tests[0] && result.tests[0].attempts
    ? result.tests[0].attempts[0]
    : null;
  if (!attempt || !attempt.outputPath || !fs.existsSync(attempt.outputPath)) return '';
  return fs.readFileSync(attempt.outputPath, 'utf8');
}
test('L2 suite: a completed native FAIL with a refused release cancels its queued sibling, keeps FAIL and joins every real child before the boundary', async (t) => {
  const cell = await l2RunNativeCleanupCell(t, 'l2-suite-native-fail-', { failing: true });
  const { rel, queuedRel, result, receipt, observed, records, escaped, ops } = cell;
  assert.equal(escaped, L2_SUITE_NO_ESCAPE, 'this suite\'s own cleanup refusal is not a genuine operation throw');
  assert.ok(result, 'the truthful partial receipt is RETURNED, never thrown away');
  assert.equal(result.verdict, 'FAIL', 'a genuine completed native FAIL survives its own cleanup uncertainty');
  assert.deepEqual(result.tests.map((row) => row.file), [rel], 'the completed FAIL row is retained');
  assert.equal(result.tests[0].verdict, 'FAIL');
  assert.equal(result.tests[0].attempts[0].verdict, 'FAIL');
  assert.equal(result.tests[0].attempts[0].exitCode, 1);
  assert.match(cell.nativeOutput, /^# fail 1$/m, 'the real native artifact is still readable after the suite');
  assert.match(cell.nativeOutput, /l2 native suite failure/);
  assert.equal(result.neverStarted.includes(queuedRel), true, 'the still-queued sibling is named, and no row is invented for it');
  assert.equal(result.neverStarted.includes(rel), false, 'the completed file is never reported as never started');
  assert.deepEqual(result.startedIncomplete, [], 'an admission that never started is never reported as started-incomplete');
  assert.equal(observed.spawns, 1, 'exactly one real child was ever started: the queued sibling never became a process');
  assert.equal(observed.closeEvents.length, 1, 'that real child reached its own native close');
  assert.equal(observed.closed, true);
  // C4: the queued sibling's admission was cancelled by THIS SUITE's own signal,
  // never by the fixture's diagnostic bound, and its real acquisition was joined.
  const queuedAdmission = cell.admissions.find((entry) => entry.label === queuedRel);
  assert.ok(queuedAdmission, 'the queued sibling really reached an admission');
  assert.equal(queuedAdmission.settled, true, 'its real acquisition settled -- nothing was orphaned');
  assert.equal(queuedAdmission.granted, false, 'it was never granted a slot');
  assert.equal(queuedAdmission.rejected, true);
  assert.equal(queuedAdmission.cancelOrigin, 'source', 'the SUITE cancelled it, not the fixture bound');
  assert.equal(ops.includes(`fixture-bound-cancelled:${queuedRel}`), false, 'the fixture bound never had to fire');
  assert.equal(cell.refusal.childClosed, true, 'the origin loan\'s refusal was observed only after its real child closed');
  assert.equal(ops.filter((op) => op === `acquire:${queuedRel}`).length, 1, 'the queued sibling is admitted exactly once: no rerun after cleanup uncertainty');
  assert.equal(ops.filter((op) => op === `acquire:${rel}`).length, 1);
  assert.deepEqual(records, [], 'cleanup uncertainty grants no cache/streak credit');
  assert.ok(receipt, 'the partial receipt is durable on disk before the caller regains control');
  assert.equal(receipt.verdict, 'FAIL');
  assert.equal(receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE, 'the fixed safe cleanup evidence code is pinned');
  assert.equal(typeof receipt.admissionFailure.message, 'string');
  assert.equal(receipt.admissionFailure.details, null);
  assert.equal(receipt.tests[0].attempts[0].cleanup.ok, false, 'the refused release is recorded on the attempt, not swallowed');
  assert.equal(receipt.tests[0].attempts[0].cleanup.lease.retryable, true);
  assert.equal(cell.recovery.ok, true, 'teardown heals the same handle');
  assert.equal(cell.joinProven, true, 'teardown positively proved every real child join and the host accounting');
  assert.equal(observed.spawns, 1, 'recovery never starts another child');
});
test('L2 suite: a completed native PASS with a refused release and an own-canceled sibling stays INCONCLUSIVE, never assertion FAIL', async (t) => {
  const cell = await l2RunNativeCleanupCell(t, 'l2-suite-native-pass-', { failing: false });
  const { rel, queuedRel, result, receipt, observed, records, escaped, ops } = cell;
  assert.equal(escaped, L2_SUITE_NO_ESCAPE, 'owned cleanup cancellation alone never throws an admission over the outcome');
  assert.ok(result);
  assert.equal(result.verdict, 'INCONCLUSIVE', 'owned cleanup cancellation alone is never an assertion FAIL and never a green suite');
  assert.deepEqual(result.tests.map((row) => row.file), [rel]);
  assert.equal(result.tests[0].verdict, 'INCONCLUSIVE');
  assert.equal(result.tests[0].exitCode, 3);
  assert.equal(result.tests[0].attempts[0].verdict, 'PASS', 'the native PASS fact is untouched by its own cleanup refusal');
  assert.equal(result.tests[0].attempts[0].exitCode, 0);
  assert.match(cell.nativeOutput, /^# fail 0$/m);
  assert.equal(result.neverStarted.includes(queuedRel), true);
  assert.equal(result.neverStarted.includes(rel), false);
  assert.deepEqual(result.startedIncomplete, []);
  assert.equal(observed.spawns, 1);
  assert.equal(observed.closed, true);
  const queuedAdmission = cell.admissions.find((entry) => entry.label === queuedRel);
  assert.equal(queuedAdmission.cancelOrigin, 'source', 'the SUITE cancelled the queued sibling, not the fixture bound');
  assert.equal(queuedAdmission.settled, true, 'its real acquisition was joined, never orphaned');
  assert.equal(ops.filter((op) => op === `acquire:${queuedRel}`).length, 1);
  assert.deepEqual(records, []);
  assert.equal(receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE);
  assert.equal(receipt.tests[0].attempts[0].cleanup.lease.ok, false);
  assert.equal(cell.recovery.ok, true);
  assert.equal(cell.joinProven, true);
  assert.equal(observed.spawns, 1);
});
// C10: the original required native composition. A previously completed FAILING
// member of an unattributable bundle sits in the tail; a REAL fallback child reports
// READY and holds until GO; another REAL fallback child completes with its own
// native failure and its successful-loan release is refused; the member's queued
// tail admission is then genuinely queued behind both held/retained claims.
//
// HONEST SCOPE: the initial bundle input is a CONTROLLED attempt fixture (its member
// record and incomplete plan are supplied, not produced by a real bundle child), so
// this is NOT proof that an initial bundle producer ran natively. Every fallback
// below -- including the refused release and the live, held child -- is a real
// `node --test` child observed through this file's independent close observers.
test('L2 suite: a completed failing member, a held real fallback child and a canceled queued fresh admission survive together', async (t) => {
  const fixture = l2SuiteNativeFixture(t, 'l2-suite-composition-');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'l2-suite-composition-')));
  fixture.world = base;
  const root = path.join(base, 'world');
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  const control = { go: path.join(base, 'GO'), ready: path.join(base, 'READY'), term: path.join(base, 'TERM_SEEN') };
  // The ONE private continuation marker of this cell: the failing fallback's own
  // prerequisite. It is a distinct path, so the held child's READY PID is never
  // overwritten.
  const failAfterHeldReady = path.join(base, 'FAIL_AFTER_HELD_READY');
  const memberRel = 'tests-integration/a-member.test.js';
  const heldRel = 'tests-integration/b-held.test.js';
  const failRel = 'tests-integration/c-fail.test.js';
  // G3 #6: the FOURTH bundle member -- an additional fresh real native file whose
  // admission genuinely queues behind the two fallback children (maxConcurrent 2).
  // The completed member's tail never reaches an admission at all on this path: the
  // `firstDone` barrier keeps it behind every unfinished first-attempt unit, so the
  // cancellation this cell proves is the cancellation of a REAL queued admission.
  const queuedRel = 'tests-integration/d-queued.test.js';
  const resultPath = path.join(base, 'source.json');
  // The already completed member: its own file exists, and its record/plan are
  // supplied by the controlled attempt below.
  writeFixture(root, memberRel, "require('node:test')('l2 member identity', () => {});\n");
  // The HELD fallback: a real child that publishes READY and then waits for the
  // driver's GO, with its own SIGTERM acknowledgement installed before READY.
  const heldFile = writeFixture(root, heldRel, l2FenceChildSource({ goFile: control.go, readyFile: control.ready, termFile: control.term }));
  writeFixture(root, queuedRel, "require('node:test')('l2 queued identity', () => {});\n");
  // The FAILING fallback (G3 #7): it may not fail (and therefore may not
  // release/refuse) until the held child's READY marker really exists. Its wait is
  // the SAME owned control channel as the held child's (fd 3), never an fs.watch
  // subscription, a fixed sleep or a custom polling loop; the parent's publication
  // may precede registration, in which case it is latched for that late registrant.
  const failFile = writeFixture(root, failRel, [
    "'use strict';",
    "const test = require('node:test');",
    controlSource(3),
    "test('l2 native failing identity', async () => {",
    `  await new Promise((resolve) => watchControl(${JSON.stringify(failAfterHeldReady)}, resolve));`,
    "  require('node:assert/strict').fail('l2 composition native failure');",
    '});',
    '',
  ].join('\n'));
  const { broker, state } = l2CompleteBroker();
  const { spawnImpl, observed, controls } = l2ObservedSpawn({ directControl: true, controlledFiles: [heldFile, failFile] });
  // Per-LABEL refusal: the failing fallback's own successful-loan release is refused
  // exactly once, so its claim (and its slot) is retained and the member's queued
  // tail admission cannot be handed that slot.
  const refusedOnce = new Set();
  let refusal = null;
  const labeledBroker = {
    excludedPorts: broker.excludedPorts,
    held: () => broker.held(),
    async acquire(request = {}) {
      const label = l2SuiteLabelOf(request.phase || request.id);
      const lease = await broker.acquire(request);
      const rawRelease = lease.release;
      return {
        ...lease,
        release: () => {
          if (label === failRel && !refusedOnce.has(label)) {
            refusedOnce.add(label);
            refusal = { label, held: broker.held(), closeEvents: observed.closeEvents.length, readySeen: fs.existsSync(control.ready) };
            return false;
          }
          return rawRelease.call(lease);
        },
      };
    },
  };
  const scheduler = new TestResourceScheduler({ maxConcurrent: 2, slotBroker: labeledBroker });
  const bounded = l2SuiteBoundedScheduler(scheduler, { broker });
  const registry = new ChildProcessRegistry({ registryPath: path.join(root, 'run', 'children.json') });
  const records = [];
  // G3 #9: the finalization-time facts are recorded INSIDE the callback, so nothing
  // depends on when this driver next resumes.
  const finalizeFacts = { ran: false, liveChildren: null, closeEvents: null, receiptExisted: null };
  const launcher = new TestProcessLauncher({
    scheduler: bounded,
    registry,
    spawnImpl,
    heartbeatIntervalMs: 10,
    resultCache: { lookup: () => null, record: (...args) => records.push(args) },
  });
  const realRunAttempt = TestProcessLauncher.prototype._runAttempt.bind(launcher);
  const nativeAttempts = [];
  const controlledBundleAttempt = {
    attempt: 1, verdict: null, cause: null, bundle: 'l2-composition-bundle', bundlePlanValid: false,
    bundleMembers: [{
      name: memberRel, ok: false, failed: [{ file: memberRel, test: 'l2 member identity' }],
      blockText: 'not ok 1 - l2 member identity\n', durationMs: 4,
    }],
    bundleMemberCompletionAuthority: [memberRel], bundleCleanupFailure: false, starved: false,
    timedOut: false, cancelled: false, exitCode: 1, signal: null,
    startedAt: '2026-10-16T00:00:00.000Z', finishedAt: '2026-10-16T00:00:01.250Z', durationMs: 1250,
    records: [], failed: [], skips: [], quarantined: [],
    cleanup: { ok: true, terminal: true, fixture: { ok: true }, lease: { ok: true } },
    resources: {}, inFlightAtStart: 0, hostLoad1m: 0, hostIdleCores: 9, foreignTestProcs: 0, brokerSlots: null,
    outputBytes: 0, outputPath: null, outputDigest: null, outputTruncated: false, stdout: '', stderr: '',
    spawnErrorCode: null, rootExists: true, terminalSummaryComplete: false, failureOutput: '',
    cpuSecondsAtKill: -1, cpuSecondsAtGraceArm: -1, idleCoresAtKill: -1, budgetMs: 0,
  };
  launcher._runAttempt = async (options) => {
    if (options.fileSpec.bundle) return controlledBundleAttempt;
    // Witness for G3 #6: which real fallback bodies were ever executed, by label and
    // attempt. The completed member's tail must never appear here.
    nativeAttempts.push(`${options.fileSpec.file}:${options.attempt}`);
    return realRunAttempt(options);
  };
  const cell = {
    base, root, memberRel, heldRel, failRel, queuedRel, resultPath, ops: bounded.ops, admissions: bounded.admissions,
    observed, broker, scheduler, records, escaped: L2_SUITE_NO_ESCAPE, result: null, receipt: null,
    refusal: null, joinProven: false, recovery: null, finalizeFacts, nativeAttempts,
  };
  // G3 #4 disposal order: open GO / cancel every fixture-owned wait FIRST, then
  // positively join the tracked suite task, every actual child and every admission,
  // and only then heal/recover the same handles and prove the accounting.
  fixture.add(async () => {
    // BOTH controls are signalled, with their original bytes, BEFORE any cancellation
    // or join: the held child's own GO, and the failing child's prerequisite marker
    // (an early publication is latched for a not-yet-registered peer).
    try { controls.signal(control.go, 'GO'); } catch { /* the world may already be gone */ }
    try { controls.signal(failAfterHeldReady, 'GO'); } catch { /* the world may already be gone */ }
    fixture.controller.abort(Object.assign(new Error('l2 fixture teardown'), { code: 'L2_FIXTURE_TEARDOWN' }));
    bounded.cancelAll();
    const joinProblems = [];
    if (!await l2JoinTrackedSuite(fixture, 'L2 suite composition')) joinProblems.push('the tracked suite task never settled');
    try { await l2JoinActualChildren(observed, 'L2 suite composition'); } catch (error) { joinProblems.push(error.message); }
    try { await bounded.joinAll(); } catch (error) { joinProblems.push(error.message); }
    if (joinProblems.length) throw new Error(`join unproven, recovery STOPPED (${joinProblems.join(' | ')})`);
    cell.joinProven = true;
    state.behaviorFor = null;
    state.behavior = 'success';
    cell.recovery = scheduler.retryFailedReleases();
    if (!cell.recovery || cell.recovery.ok !== true) {
      throw new Error(`teardown: the failed-release retry was not proven ok (${JSON.stringify(cell.recovery)})`);
    }
    for (const row of bounded.grantedLeases) {
      if (row.record.released || !row.record.lease) continue;
      row.record.lease.release();
    }
    if (broker.held() !== 0) throw new Error(`teardown: broker still holds ${broker.held()} claim(s)`);
    const snap = scheduler.snapshot();
    if (snap.active.length) throw new Error('teardown: scheduler still has active leases');
    if (snap.queued.length) throw new Error('teardown: scheduler still has queued requests');
    if (snap.failedReleases !== undefined) throw new Error('teardown: release debt remains pending');
  });
  const pending = launcher.runSuite({
    project: 'root',
    rootDir: root,
    runRoot: path.join(root, 'run'),
    lane: 'integration',
    mode: 'development',
    signal: fixture.controller.signal,
    files: [{ bundle: { id: 'l2-composition-bundle', files: [memberRel, heldRel, failRel, queuedRel] }, resources: ['pure'] }],
    baseEnv: inheritedProducerEnv(),
    tree: '1'.repeat(40),
    artifactDigest: '2'.repeat(64),
    resultPath,
    finalizeSuite: () => {
      // Recorded AT the boundary: no finalization may happen while any real child is
      // still live, whatever this driver observes later.
      finalizeFacts.ran = true;
      finalizeFacts.liveChildren = observed.children.filter((child) => child.exitCode === null && child.signalCode === null).length;
      finalizeFacts.closeEvents = observed.closeEvents.length;
      finalizeFacts.receiptExisted = fs.existsSync(resultPath);
      return true;
    },
  });
  fixture.pending = pending.then(() => {}, () => {});
  const run = pending.then((value) => { cell.result = value; return value; }, (error) => { cell.escaped = error; throw error; });
  run.catch(() => { /* observed through `cell` */ });
  // Driver barrier: the held child must be genuinely READY, and the failing child's
  // refused release must be observed, before this driver opens GO. The claim that the
  // held child was LIVE at that instant is proved by the facts captured INSIDE the
  // refusal wrapper (G3 #9), not by anything this driver polls afterwards.
  await waitFor(() => fs.existsSync(control.ready), { intervalMs: 25, label: 'l2 composition: the held fallback child READY' });
  // Immediately AFTER that existing READY wait, and BEFORE the refused-release
  // barrier: this is what lets the failing fallback run, so it can only fail once the
  // held child is really READY. Published early it is latched; published late it
  // reaches a live registrant.
  controls.signal(failAfterHeldReady, 'GO');
  await waitFor(() => refusal !== null, { intervalMs: 25, label: 'l2 composition: the failing fallback child refused release' });
  cell.refusal = refusal;
  controls.signal(control.go, 'GO');
  // Bounded wait for the SOURCE's own settlement. A source that never notifies its
  // owner (the frozen baseline) is rescued through this fixture's INDEPENDENT
  // controls instead of trapping this body -- and the rescue stays visible in the
  // evidence as a fixture-origin cancellation.
  cell.settledBySource = await l2JoinTrackedSuite(fixture, 'L2 suite composition');
  if (!cell.settledBySource) {
    fixture.controller.abort(Object.assign(new Error('l2 fixture rescue'), { code: 'L2_FIXTURE_RESCUE' }));
    bounded.cancelAll();
  }
  await run.catch(() => { /* observed through `cell` */ });
  cell.receiptExistedAfterRun = fs.existsSync(resultPath);
  cell.receipt = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : null;
  await fixture.dispose();
  assert.equal(cell.settledBySource, true,
    'the suite reached its own terminal state after its cleanup cancellation, without this fixture\'s rescue');
  // G3 #9: the boundary itself was reached with every real child already closed.
  assert.equal(finalizeFacts.ran, true, 'the boundary really ran for this returned partial');
  assert.equal(finalizeFacts.liveChildren, 0, 'no finalization may happen while a real fallback child is still live');
  assert.equal(finalizeFacts.closeEvents, 2, 'both fallback children had closed by the time the boundary ran');
  assert.equal(finalizeFacts.receiptExisted, false, 'the boundary is observed before any receipt is persisted');
  assert.equal(cell.refusal.readySeen, true, 'the marker barrier really held: READY existed before the failing child was allowed to fail');
  assert.equal(cell.refusal.closeEvents, 1, 'only the failing child had closed when its release was refused; the held child was still live');
  assert.equal(cell.refusal.held, 2, 'both real fallback children held their claims when the refusal was observed');
  assert.equal(cell.observed.spawns, 2, 'exactly the two fallback children started; neither the queued fresh admission nor the member\'s tail became a process');
  assert.equal(cell.observed.closeEvents.length, 2, 'both real children reached their own native close before this cell moved on');
  assert.equal(cell.escaped, L2_SUITE_NO_ESCAPE, 'this suite\'s own cleanup cancellation is not a genuine operation throw');
  assert.ok(cell.result, 'the truthful partial is RETURNED, never thrown away');
  assert.equal(cell.result.verdict, 'FAIL', 'the genuine native FAIL keeps the suite at FAIL1');
  const rows = new Map(cell.result.tests.map((row) => [row.file, row]));
  assert.ok(rows.has(failRel), 'the genuinely failing fallback keeps its own row');
  assert.equal(rows.get(failRel).verdict, 'FAIL');
  assert.equal(rows.get(failRel).attempts[0].verdict, 'FAIL');
  assert.equal(rows.get(failRel).attempts[0].exitCode, 1);
  const memberRow = rows.get(memberRel);
  assert.ok(memberRow, 'the previously completed member keeps its row');
  assert.equal(memberRow.verdict, 'FAIL', 'the completed member FAIL survives its canceled tail retry');
  assert.equal(memberRow.attempts.length, 1, 'the suppressed tail retry produced no executed and no fabricated attempt');
  assert.equal(memberRow.attempts[0].verdict, 'FAIL');
  // G3 #6: on THIS compound path the completed member's tail never reaches an
  // admission at all -- the `firstDone` barrier keeps it behind every unfinished
  // first-attempt unit. The cancellation proved here is the cancellation of the
  // FOURTH member's real queued fresh admission.
  assert.equal(cell.nativeAttempts.includes(`${memberRel}:2`), false,
    'the completed member\'s tail retry was suppressed BEFORE any admission');
  assert.equal(cell.ops.includes(`acquire:${memberRel}`), false,
    'no admission was ever requested for the completed member\'s tail (zero tail acquires)');
  const tailAdmission = cell.admissions.find((entry) => entry.label === queuedRel);
  assert.ok(tailAdmission, 'the fourth member\'s fresh admission really reached the scheduler');
  assert.equal(tailAdmission.granted, false, 'that queued admission was never granted a slot');
  assert.equal(tailAdmission.cancelOrigin, 'source', 'the SUITE canceled the queued admission, never this fixture\'s diagnostic bound');
  assert.equal(cell.ops.includes(`fixture-bound-cancelled:${queuedRel}`), false, 'the fixture bound never had to fire');
  // G3 #8: a canceled held body with no independent native failure is STARTED
  // INCOMPLETE -- it is not manufactured into a completed adjudicated row -- while the
  // never-started file is the queued fresh member, never the completed member.
  assert.equal(cell.result.startedIncomplete.includes(heldRel), true,
    'the canceled held fallback is reported as started-incomplete');
  assert.equal(cell.result.neverStarted.includes(queuedRel), true,
    'the queued fresh member never started and is named');
  assert.equal(cell.result.neverStarted.includes(memberRel), false,
    'the previously completed member is never reported as never started');
  assert.equal(cell.result.neverStarted.includes(failRel), false,
    'the genuinely failing fallback started and is never reported as never started');
  assert.deepEqual(cell.records, [], 'no cache/streak credit follows cleanup cancellation');
  assert.equal(cell.joinProven, true, 'teardown proved every real child join and the host accounting');
  assert.equal(cell.recovery.ok, true, 'teardown healed the same handle');
});
