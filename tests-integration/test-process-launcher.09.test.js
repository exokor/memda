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
const quarantineLib = require('../tools/quarantine-lib');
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
// ---------------------------------------------------------------------------
// Suite qualification with ACTUAL native children (the successful-loan
// closure contract).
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
    // An INDEPENDENT fixture cancellation, so a diagnostic escape can retire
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
          // `released` may become true ONLY for a literal `ok === true`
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
// One fixture-owned teardown for every native cell. Order is the contract --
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
    // An INDEPENDENT fixture cancellation, handed to the launcher through the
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
// Positively join the TRACKED suite task with a bound. Returns whether the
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
// ---------------------------------------------------------------------------
// The STAGE-POSITIVE native registration.
//
// A review note claims `isCleanupCanceledOnlyRow` filters ANY row whose attempts were
// marked canceled -- even when a real failing test (or a real release-policy skip
// violation) COMPLETED BEFORE the cancellation. This registration decides the
// actual contract from a real composition instead of reasoning about it, and it
// deliberately does NOT implement that note's suggested blanket
// `hasNativeFailure`-after-abort shortcut: a derivative cancellation-generated FAIL
// must never manufacture a native failure.
//
//   * `a-origin` is a real native PASS held on its OWN private GO;
//   * `b-held` is a real native file whose FIRST registration really completes
//     (fails / skips / passes) and whose SECOND registration is the existing
//     l2FenceChildSource held window;
//   * the ACTUAL held child's stdout is TEEd inside the spawn wrapper BEFORE that
//     child is handed back to the launcher, and the earlier record is positively
//     parsed out of that tee with the launcher's own `parseTapRecords` export --
//     READY (or a later full-output read) is never accepted as timing proof;
//   * only after BOTH children are READY and the earlier record is witnessed does
//     the driver open the ORIGIN's GO. The origin really closes, and its own
//     successful-loan release is refused exactly once (the same handle succeeds
//     later), so the suite's own cleanup abort provably lands while the held child
//     is still genuinely alive.
//
// Disposal order: open EVERY GO control first, cancel
// every fixture-owned wait, POSITIVELY join the tracked suite task, every actual
// child and every admission, THEN heal the deliberate refusal on its same handle
// and prove the host accounting. An unproven join keeps the world and fails loudly.
// ---------------------------------------------------------------------------
function l2FenceChildSourceWithEarlier({ goFile, readyFile, termFile, earlierName, earlierBody }) {
  // A separately named `require('node:test')` binding: this source is concatenated
  // with l2FenceChildSource below, whose own `const test` binding must not be
  // redeclared. The earlier registration runs and completes FIRST; the fence test
  // then holds the process open exactly as it does today.
  const earlier = [
    "'use strict';",
    "const l2EarlierTest = require('node:test');",
    `l2EarlierTest(${JSON.stringify(earlierName)}, ${earlierBody});`,
    '',
  ].join('\n');
  return `${earlier}\n${l2FenceChildSource({ goFile, readyFile, termFile })}`;
}
// The three earlier-registration bodies. `fail` and `skip` are real native
// outcomes (never synthetic rows); `pass` is the positive control.
const L2_STAGE_EARLIER_BODIES = {
  fail: "() => { require('node:assert/strict').fail('l2 earlier native failure'); }",
  skip: "(t) => { t.skip('l2 earlier skip'); }",
  pass: '() => {}',
  // The SAME genuine failing body as `fail`. The only difference is the PRIVATE
  // quarantine index handed to runSuite below, so the earlier record really is `not
  // ok` AND really is quarantine-attributed -- its failure is never pretended away.
  quarantined: "() => { require('node:assert/strict').fail('l2 earlier native failure'); }",
};
async function l2RunNativeStageCell(t, prefix, { variant }) {
  const fixture = l2SuiteNativeFixture(t, prefix);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fixture.world = base;
  const root = path.join(base, 'world');
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  const originRel = 'tests-integration/a-origin.test.js';
  const heldRel = 'tests-integration/b-held.test.js';
  const originControl = { go: path.join(base, 'ORIGIN_GO'), ready: path.join(base, 'ORIGIN_READY'), term: path.join(base, 'ORIGIN_TERM_SEEN') };
  const heldControl = { go: path.join(base, 'HELD_GO'), ready: path.join(base, 'HELD_READY'), term: path.join(base, 'HELD_TERM_SEEN') };
  const earlierName = `l2 earlier ${variant} identity`;
  // Quarantine-policy reuse, no new policy: ONE synthetic, IN-MEMORY quarantine
  // index naming exactly this cell's earlier record, built with the existing
  // `quarantineLib` helper. No `quarantine.json`, no real ledger read or write, no
  // new module/API. Every other variant keeps `null`, so their policies are unchanged.
  const quarantineIndex = variant === 'quarantined'
    ? quarantineLib.buildQuarantineIndex([{
      file: heldRel,
      test: earlierName,
      evidence: 'l2 synthetic in-memory index (no quarantine.json, no ledger write)',
      owner: 'l2-suite-fixture',
      created: '2026-10-16',
      expires: '2099-01-01',
    }])
    : null;
  // The EXACT absolute program paths this driver just wrote: the only two files whose
  // children are given the owned extra pipes below.
  const originFile = writeFixture(root, originRel, l2FenceChildSource({
    goFile: originControl.go, readyFile: originControl.ready, termFile: originControl.term,
  }));
  const heldFile = writeFixture(root, heldRel, l2FenceChildSourceWithEarlier({
    goFile: heldControl.go, readyFile: heldControl.ready, termFile: heldControl.term,
    earlierName, earlierBody: L2_STAGE_EARLIER_BODIES[variant],
  }));
  const resultPath = path.join(base, 'source.json');
  const { broker, state } = l2CompleteBroker();
  const { spawnImpl, observed, controls } = l2ObservedSpawn({ directControl: true, controlledFiles: [originFile, heldFile] });
  // The ACTUAL children, captured OUTSIDE the launcher's own fence, with the held
  // child's stdout TEED before the launcher ever receives the child.
  const spawned = { origin: null, held: null, heldText: '', originText: '' };
  const teeingSpawn = (command, args, options) => {
    const child = spawnImpl(command, args, options);
    const file = String(args[args.length - 1]);
    if (file.includes('b-held')) {
      spawned.held = child;
      child.stdout?.on('data', (chunk) => { spawned.heldText += chunk.toString(); });
    } else if (file.includes('a-origin')) {
      spawned.origin = child;
      // PASSIVE tee: an ADDITIONAL 'data' listener beside production's own consumer,
      // never a replacement, a re-pipe or a read(). Retention is bounded, and the
      // text is reported (bounded again) only by the failure sink below -- no
      // assertion on any healthy path reads it.
      child.stdout?.on('data', (chunk) => {
        spawned.originText = `${spawned.originText}${chunk.toString()}`.slice(-L2_DIAGNOSTIC_TAIL_CHARS);
      });
    }
    return child;
  };
  // Per-LABEL refusal on the RAW broker: the ORIGIN's own successful-loan release is
  // refused exactly once (its same handle succeeds later, during this fixture's
  // healing), and every other release stays ordinary. The facts this cell asserts on
  // are captured INSIDE the callback, so nothing depends on when the driver resumes.
  const refusedOnce = new Set();
  const refusal = { observed: false };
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
          if (label === originRel && !refusedOnce.has(label)) {
            refusedOnce.add(label);
            refusal.observed = true;
            refusal.label = label;
            refusal.held = broker.held();
            refusal.closeEvents = observed.closeEvents.length;
            refusal.originClosed = spawned.origin
              ? (spawned.origin.exitCode !== null || spawned.origin.signalCode !== null) : null;
            refusal.heldChildLive = spawned.held
              ? (spawned.held.exitCode === null && spawned.held.signalCode === null) : null;
            refusal.originReady = fs.existsSync(originControl.ready);
            refusal.heldReady = fs.existsSync(heldControl.ready);
            refusal.earlier = parseTapRecords(spawned.heldText)
              .find((record) => record.name === earlierName) || null;
            return false;
          }
          return rawRelease.call(lease);
        },
      };
    },
  };
  // maxConcurrent 2: exactly these two real children are admitted together.
  const scheduler = new TestResourceScheduler({ maxConcurrent: 2, slotBroker: labeledBroker });
  const bounded = l2SuiteBoundedScheduler(scheduler, { broker });
  const registry = new ChildProcessRegistry({ registryPath: path.join(root, 'run', 'children.json') });
  const records = [];
  // Recorded INSIDE the callback, so "no recovery/finalizer/boundary while the held
  // child is still live" is a fact of the run, not of this driver's scheduling.
  const finalizeFacts = { ran: false, liveChildren: null, closeEvents: null, receiptExisted: null, heldLive: null };
  const launcher = new TestProcessLauncher({
    scheduler: bounded,
    registry,
    spawnImpl: teeingSpawn,
    heartbeatIntervalMs: 10,
    resultCache: { lookup: () => null, record: (...args) => records.push(args) },
  });
  const cell = {
    base, root, originRel, heldRel, resultPath, variant, earlierName,
    ops: bounded.ops, admissions: bounded.admissions, grantedLeases: bounded.grantedLeases,
    observed, broker, scheduler, records, refusal, finalizeFacts,
    escaped: L2_SUITE_NO_ESCAPE, result: null, receipt: null, receiptExisted: false,
    earlierRecord: null, heldLiveAtOriginGo: null, termAck: false, heldLiveAtTermAck: null,
    boundaryRanWhileHeldChildLive: null, settledBySource: null, joinProven: false, recovery: null,
  };
  // Disposal order: EVERY GO opens first, then the fixture's own cancellation,
  // then a POSITIVE join of the tracked suite / every actual child / every admission,
  // and only then the same-handle recovery plus the host accounting.
  fixture.add(async () => {
    // EVERY GO opens first, with its ORIGINAL bytes ('GO') at its original point.
    try { controls.signal(originControl.go, 'GO'); } catch { /* the world may already be gone */ }
    try { controls.signal(heldControl.go, 'GO'); } catch { /* the world may already be gone */ }
    fixture.controller.abort(Object.assign(new Error('l2 fixture teardown'), { code: 'L2_FIXTURE_TEARDOWN' }));
    bounded.cancelAll();
    const joinProblems = [];
    if (!await l2JoinTrackedSuite(fixture, `L2 stage ${variant}`)) joinProblems.push('the tracked suite task never settled');
    try { await l2JoinActualChildren(observed, `L2 stage ${variant}`); } catch (error) { joinProblems.push(error.message); }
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
    // Per-cell EXPLICIT mode: only the release-policy variant runs as `release`.
    mode: variant === 'skip' ? 'release' : 'development',
    // The private in-memory index (null for every other variant).
    quarantineIndex,
    signal: fixture.controller.signal,
    files: [
      { file: originRel, resources: ['pure'], attempts: 1, cache: { eligible: true, digest: '5'.repeat(64) } },
      { file: heldRel, resources: ['pure'], attempts: 1, expectedSkips: [], cache: { eligible: true, digest: '6'.repeat(64) } },
    ],
    baseEnv: inheritedProducerEnv(),
    tree: '7'.repeat(40),
    artifactDigest: '8'.repeat(64),
    resultPath,
    finalizeSuite: () => {
      // Recorded AT the boundary: no finalization may happen while any real child is
      // still live, whatever this driver observes later.
      finalizeFacts.ran = true;
      finalizeFacts.liveChildren = observed.children
        .filter((child) => child.exitCode === null && child.signalCode === null).length;
      finalizeFacts.closeEvents = observed.closeEvents.length;
      finalizeFacts.receiptExisted = fs.existsSync(resultPath);
      finalizeFacts.heldLive = spawned.held
        ? (spawned.held.exitCode === null && spawned.held.signalCode === null) : null;
      return true;
    },
  });
  fixture.pending = pending.then(() => {}, () => {});
  const run = pending.then((value) => { cell.result = value; return value; }, (error) => { cell.escaped = error; throw error; });
  run.catch(() => { /* observed through `cell` */ });
  // Stage-positive barrier: BOTH children READY, and the held child's EARLIER record
  // positively parsed out of its own stdout tee. READY alone is not proof of order.
  await waitFor(() => fs.existsSync(originControl.ready), { intervalMs: 25, label: 'l2 stage: the origin child READY' });
  await waitFor(() => fs.existsSync(heldControl.ready), { intervalMs: 25, label: 'l2 stage: the held child READY' });
  await waitFor(() => {
    cell.earlierRecord = parseTapRecords(spawned.heldText).find((record) => record.name === earlierName) || null;
    return cell.earlierRecord !== null;
  }, { intervalMs: 25, label: 'l2 stage: the held child\'s earlier TAP record' });
  // Only NOW does the ORIGIN's own GO open: the suite's cleanup abort can therefore
  // only be triggered while the held child is still genuinely live and its earlier
  // record is already on stdout.
  cell.heldLiveAtOriginGo = spawned.held
    ? (spawned.held.exitCode === null && spawned.held.signalCode === null) : null;
  // The ORIGIN's own GO, with its original bytes ('GO') at this same point.
  controls.signal(originControl.go, 'GO');
  try {
    await waitFor(() => refusal.observed, { intervalMs: 25, label: 'l2 stage: the origin release refusal' });
  } catch (error) {
    // ONLY this wait is caught, and only to record PASSIVE facts before the fixture's
    // own disposal changes the evidence (disposal opens every GO and cancels the run).
    // It localizes the two competing explanations: the origin really reached its own
    // native close and the release callback never ran, versus the origin GO was
    // published while the child never completed. No control file, deadline, sibling
    // wait, assertion or recovery is touched here, and the EXACT original error is
    // rethrown -- the cell still fails for the same reason it would have.
    l2EmitFailureDiagnostic({
      label: `l2 stage origin-release-refusal ${variant}`,
      files: [
        originControl.go, originControl.ready, originControl.term,
        heldControl.go, heldControl.ready, heldControl.term,
      ],
      children: [spawned.origin, spawned.held],
      closeEvents: observed.closeEvents,
      earlier: cell.earlierRecord || refusal.earlier || null,
      facts: {
        variant,
        originGoWritten: fs.existsSync(originControl.go),
        spawns: observed.spawns,
        closeEventCount: observed.closeEvents.length,
        earlierParsed: cell.earlierRecord !== null,
        heldLiveAtOriginGo: cell.heldLiveAtOriginGo,
        refusalObserved: refusal.observed === true,
        refusalLabel: refusal.label ?? null,
        refusalHeld: refusal.held ?? null,
        refusalCloseEvents: refusal.closeEvents ?? null,
        refusalOriginClosed: refusal.originClosed ?? null,
        refusalHeldChildLive: refusal.heldChildLive ?? null,
        refusalOriginReady: refusal.originReady ?? null,
        refusalHeldReady: refusal.heldReady ?? null,
        refusalEarlierOk: refusal.earlier ? refusal.earlier.ok : null,
        refusalEarlierSkip: refusal.earlier ? refusal.earlier.skip : null,
        refusalEarlierName: refusal.earlier ? refusal.earlier.name : null,
        finalizeRan: finalizeFacts.ran,
        finalizeLiveChildren: finalizeFacts.liveChildren,
        finalizeCloseEvents: finalizeFacts.closeEvents,
        finalizeReceiptExisted: finalizeFacts.receiptExisted,
        finalizeHeldLive: finalizeFacts.heldLive,
        fixtureAborted: fixture.controller.signal.aborted === true,
      },
      tails: [
        { name: path.basename(originRel), text: spawned.originText },
        { name: path.basename(heldRel), text: spawned.heldText },
      ],
    });
    throw error;
  }
  // The suite's own abort must really reach the held child: its SIGTERM handler
  // (installed before READY) acknowledges it.
  await waitFor(() => fs.existsSync(heldControl.term), { intervalMs: 25, label: 'l2 stage: the held child TERM acknowledgement' });
  cell.termAck = true;
  cell.heldLiveAtTermAck = spawned.held
    ? (spawned.held.exitCode === null && spawned.held.signalCode === null) : null;
  cell.boundaryRanWhileHeldChildLive = finalizeFacts.ran;
  // Cooperation, not signalling: the held child's own GO is what lets it finish.
  controls.signal(heldControl.go, 'GO');
  cell.settledBySource = await l2JoinTrackedSuite(fixture, `L2 stage ${variant}`);
  if (!cell.settledBySource) {
    fixture.controller.abort(Object.assign(new Error('l2 fixture rescue'), { code: 'L2_FIXTURE_RESCUE' }));
    bounded.cancelAll();
  }
  await run.catch(() => { /* observed through `cell` */ });
  // Read the receipt/output BEFORE disposal removes the private world.
  cell.receiptExisted = fs.existsSync(resultPath);
  cell.receipt = cell.receiptExisted ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : null;
  // The ORIGIN file's own real native artifact, read from its own retained row --
  // never from an assumed row position.
  const originResultRow = cell.result && Array.isArray(cell.result.tests)
    ? cell.result.tests.find((row) => row.file === originRel) : null;
  cell.originOutputPath = originResultRow && Array.isArray(originResultRow.attempts) && originResultRow.attempts[0]
    ? originResultRow.attempts[0].outputPath : null;
  cell.nativeOutput = cell.originOutputPath && fs.existsSync(cell.originOutputPath)
    ? fs.readFileSync(cell.originOutputPath, 'utf8') : '';
  // The held child's own raw stdout and its INDEPENDENT native close receipt, read
  // while the private world still exists (the independent-close path needs both
  // to be reachable from this cell).
  cell.heldNativeOutput = spawned.heldText;
  cell.heldNativeClose = observed.closeEvents.find((entry) => entry.pid === spawned.held?.pid) || null;
  cell.stageQuarantineIndex = quarantineIndex;
  cell.quarantineIndexMatched = quarantineIndex !== null
    && quarantineLib.findQuarantineEntry(quarantineIndex, heldRel, earlierName) !== null;
  await fixture.dispose();
  return cell;
}
test('L2 suite: an earlier completed native record survives the suite\'s own stage-proven cleanup cancellation', async (t) => {
  for (const variant of ['fail', 'skip', 'pass', 'quarantined']) {
    await t.test(`L2 suite: the ${variant} variant keeps its own independently completed record`, async (st) => {
      const cell = await l2RunNativeStageCell(st, `l2-suite-stage-${variant}-`, { variant });
      // ---- the STAGE witnesses, all captured inside the callbacks ----
      assert.equal(cell.refusal.observed, true, 'the origin\'s own successful-loan release was really refused');
      assert.equal(cell.refusal.label, cell.originRel, 'the refusal belongs to the ORIGIN file, never to the held child');
      assert.equal(cell.refusal.originReady, true, 'the origin child had really reached READY');
      assert.equal(cell.refusal.heldReady, true, 'the held child had really reached READY');
      assert.equal(cell.refusal.originClosed, true, 'the origin child had really closed before its release was refused');
      assert.equal(cell.refusal.heldChildLive, true, 'the held child was still LIVE when the origin release was refused');
      assert.equal(cell.heldLiveAtOriginGo, true, 'the held child was still live when this driver opened the origin GO');
      assert.equal(cell.refusal.closeEvents, 1,
        'only the ORIGIN child had reached its native close when the refusal was observed');
      assert.ok(cell.refusal.earlier,
        'the held child\'s EARLIER record was already on its own stdout when the refusal was observed');
      assert.ok(cell.earlierRecord, 'the earlier record was positively parsed before the origin GO was opened');
      assert.equal(cell.refusal.held, 2, 'both real children still held their claims at the refusal');
      assert.equal(cell.termAck, true,
        'the suite\'s own cleanup abort really sent SIGTERM to the held child (its handler acknowledged)');
      // Node25.2.1's test harness also handles SIGTERM and exits after cancelling
      // pending tests (internal/test_runner/harness.js:244-284). Its own close may
      // legitimately win before this driver's ACK poll. Refusal-time liveness
      // above and callback-time close facts below carry the ownership proof.
      if (cell.heldLiveAtTermAck) {
        assert.equal(cell.boundaryRanWhileHeldChildLive, false,
          'a boundary cannot run while this driver still positively observes the child live');
      }
      // ---- the boundary itself was reached with every real child already closed ----
      assert.equal(cell.finalizeFacts.ran, true, 'the boundary really ran for this returned partial');
      assert.equal(cell.finalizeFacts.liveChildren, 0,
        'no finalization may happen while a real child is still live');
      assert.equal(cell.finalizeFacts.closeEvents, 2, 'both real children had closed by the time the boundary ran');
      assert.equal(cell.finalizeFacts.receiptExisted, false, 'the boundary is observed before any receipt is persisted');
      assert.equal(cell.finalizeFacts.heldLive, false, 'the held child had really retired at the boundary');
      // ---- the run itself ----
      assert.equal(cell.observed.spawns, 2, 'exactly the two real children started');
      assert.equal(cell.observed.closeEvents.length, 2, 'both real children reached their own native close');
      assert.equal(cell.ops.includes(`fixture-bound-cancelled:${cell.originRel}`), false,
        'the fixture diagnostic bound never had to cancel the origin admission');
      assert.equal(cell.ops.includes(`fixture-bound-cancelled:${cell.heldRel}`), false,
        'the fixture diagnostic bound never had to cancel the held admission');
      assert.equal(cell.escaped, L2_SUITE_NO_ESCAPE,
        'this suite\'s own cleanup cancellation is not a genuine operation throw');
      assert.ok(cell.result, 'the truthful partial is RETURNED, never thrown away');
      assert.equal(cell.settledBySource, true,
        'the suite reached its own terminal state after its cleanup cancellation, without this fixture\'s rescue');
      assert.deepEqual(cell.records, [], 'no cache/flake/streak credit follows cleanup cancellation');
      assert.ok(cell.receipt, 'the partial receipt is durable on disk');
      // ---- the ORIGIN keeps its native PASS fact, qualified INCONCLUSIVE ----
      const rows = new Map(cell.result.tests.map((row) => [row.file, row]));
      const originRow = rows.get(cell.originRel);
      assert.ok(originRow, 'the completed origin file keeps its row');
      assert.equal(originRow.attempts[0].verdict, 'PASS', 'the origin\'s native PASS fact is untouched');
      assert.equal(originRow.verdict, 'INCONCLUSIVE', 'its own cleanup doubt never becomes an assertion FAIL');
      assert.equal(originRow.exitCode, 3);
      // ---- the variant-specific contract ----
      const earlier = cell.refusal.earlier;
      const heldRow = rows.get(cell.heldRel);
      if (variant === 'pass') {
        assert.equal(earlier.ok, true, 'the held child really printed a PASSING earlier record');
        assert.equal(earlier.skip, null, 'the positive control is a real pass, not a skip');
        assert.equal(heldRow, undefined,
          'a held body with no independent failure of its own owns no adjudicated row');
        assert.equal(cell.result.startedIncomplete.includes(cell.heldRel), true,
          'the canceled held body is reported as started-incomplete');
        assert.equal(cell.result.verdict, 'INCONCLUSIVE',
          'a canceled held body with no independent failure never becomes an assertion FAIL');
        assert.equal(cell.receipt.verdict, 'INCONCLUSIVE');
        assert.equal(cell.receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE,
          'the fixed safe cleanup evidence code is pinned');
        assert.equal(cell.receipt.admissionFailure.details, null);
      } else if (variant === 'quarantined') {
        // Quarantine-policy reuse, no new policy: the held child's earlier record
        // really IS a failing `not ok` record, but in DEVELOPMENT a
        // quarantine-attributed pre-abort record is NOT an independent native failure.
        // This suite's own later cancellation must therefore stay DERIVATIVE -- exactly
        // the positive control's shape, and never an adjudicated FAIL.
        assert.equal(earlier.ok, false,
          'the held child really printed a FAILING earlier record -- its failure is never pretended into a PASS');
        assert.equal(earlier.skip, null, 'a genuine assert.fail is not a skip');
        assert.equal(cell.quarantineIndexMatched, true,
          'the earlier record really matched the private quarantine index, so the policy reuse is not vacuous');
        assert.equal(heldRow === undefined, true,
          'a pre-abort QUARANTINED record owns no adjudicated row once its later cancellation is derived');
        assert.equal(cell.result.startedIncomplete.includes(cell.heldRel), true,
          'the canceled held body is reported as started-incomplete despite its quarantined pre-abort failure');
        assert.equal(cell.result.verdict, 'INCONCLUSIVE',
          'a quarantined pre-abort record never promotes a later cancellation-generated not ok into FAIL');
        assert.equal(cell.receipt.verdict, 'INCONCLUSIVE');
        assert.equal(cell.receipt.harnessFailure, undefined,
          'no synthetic harness failure is invented for the quarantined record');
        assert.equal(cell.receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE,
          'the fixed safe cleanup evidence code is pinned');
        assert.equal(cell.receipt.admissionFailure.details, null);
        // Node can end the canceled run with an incomplete plan rather than emit
        // another TAP record. Either way its terminal FAIL is derivative, not a
        // new independently observed test failure.
        assert.ok(cell.heldNativeClose, 'the held child has its independent native close receipt');
        const canceledClassification = classifyAttempt({
          mode: 'development', output: cell.heldNativeOutput,
          exitCode: cell.heldNativeClose.code, error: null, timedOut: false,
          file: path.join(cell.root, cell.heldRel), rootDir: cell.root,
          quarantineIndex: cell.stageQuarantineIndex,
        });
        assert.equal(canceledClassification.verdict, 'FAIL',
          'the actual post-cancellation terminal classification would fail without provenance qualification');
        assert.equal(cell.heldNativeClose.signal !== null || cell.heldNativeClose.code !== 0, true,
          'the held child really retired by cancellation rather than by a green run');
      } else {
        if (variant === 'fail') {
          assert.equal(earlier.ok, false, 'the held child really printed a FAILING earlier record');
        } else {
          assert.equal(earlier.ok, true, 'a release-policy skip is still a completed record');
          assert.equal(earlier.skip, 'SKIP', 'the held child really printed an unexpected SKIP record');
          assert.equal(cell.result.skips.some((entry) => entry.file === cell.heldRel && entry.id === cell.earlierName), true,
            'the unexpected skip is attributed to this file and this test id');
        }
        assert.ok(heldRow, 'the earlier completed native record keeps its own row');
        // The retained row still carries the real native lifetime it really
        // produced: the earlier record is on the attempt, never flattened into a
        // bare started-incomplete marker.
        assert.equal(heldRow.attempts.length, 1);
        assert.equal(heldRow.attempts[0].records.some((record) => record.name === cell.earlierName), true,
          'the earlier completed native record stays on the retained row');
        assert.equal(heldRow.attempts[0].cancelled, true,
          'the row is retained THOUGH the later cleanup cancellation really reached this attempt');
        assert.equal(heldRow.verdict, 'FAIL',
          'a genuine earlier native/release-policy failure survives the later cleanup cancellation');
        // Cancellation may add a later failed TAP record even to the early-SKIP
        // cell. Preserve the real terminal classification, not a fabricated PASS:
        // only the earlier record is independent of this cleanup cancellation.
        assert.ok(cell.heldNativeClose, 'the held child has its independent native close receipt');
        const nativeClassification = classifyAttempt({
          mode: variant === 'skip' ? 'release' : 'development',
          output: cell.heldNativeOutput,
          exitCode: cell.heldNativeClose.code,
          error: null,
          timedOut: false,
          file: path.join(cell.root, cell.heldRel),
          rootDir: cell.root,
          quarantineIndex: null,
        });
        assert.equal(heldRow.attempts[0].verdict, nativeClassification.verdict,
          'suite qualification never rewrites the terminal native classification');
        assert.equal(heldRow.attempts[0].exitCode, cell.heldNativeClose.code,
          'the original native exit code survives unchanged');
        assert.equal(cell.result.startedIncomplete.includes(cell.heldRel), false,
          'a row with its own completed failure is never reduced to started-incomplete');
        assert.equal(cell.result.verdict, 'FAIL', 'the genuine earlier failure keeps the suite at FAIL');
        assert.equal(cell.receipt.verdict, 'FAIL');
        assert.equal(heldRow.exitCode, 1);
      }
      // The origin's real native artifact is still readable while the world exists.
      assert.match(cell.nativeOutput, /^# tests 1$/m, 'the origin\'s real native artifact survived the cleanup abort');
      assert.match(cell.nativeOutput, /^# pass 1$/m, 'and really records its native PASS');
      assert.equal(cell.joinProven, true, 'teardown positively proved every real child join and the host accounting');
      assert.equal(cell.recovery.ok, true, 'teardown healed the same refused handle');
      assert.equal(cell.observed.spawns, 2, 'recovery never started another child');
    });
  }
});
