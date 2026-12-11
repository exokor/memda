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
// ---------------------------------------------------------------------------
// Suite qualification with ACTUAL native children (design: the successful-loan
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
// Capture ONLY this run's own `[test-result] <path>` reference, which production
// writes with a synchronous `fs.writeSync(1, ...)` (and, on other paths, through the
// stdout/stderr streams). Every unrelated write is forwarded unchanged, and the
// interceptors are restored by the caller's finally. No async EPIPE oracle, no
// globally swallowed warning/TAP output.
const L2_SUITE_REFERENCE_PREFIX = '[test-result] ';
function l2SuiteReferenceCapture() {
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  const originalWriteSync = fs.writeSync;
  const hits = [];
  const referenceOf = (chunk) => {
    const text = typeof chunk === 'string'
      ? chunk
      : (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    return text.startsWith(L2_SUITE_REFERENCE_PREFIX) ? text : null;
  };
  const wrap = (stream, original) => {
    const forward = original.bind(stream);
    return (chunk, encoding, callback) => {
      const text = referenceOf(chunk);
      if (text === null) return forward(chunk, encoding, callback);
      hits.push(text);
      const done = typeof encoding === 'function' ? encoding : callback;
      if (typeof done === 'function') done();
      return true;
    };
  };
  process.stdout.write = wrap(process.stdout, originalStdoutWrite);
  process.stderr.write = wrap(process.stderr, originalStderrWrite);
  fs.writeSync = (fd, chunk, ...rest) => {
    const text = (fd === 1 || fd === 2) ? referenceOf(chunk) : null;
    if (text === null) return originalWriteSync(fd, chunk, ...rest);
    hits.push(text);
    return Buffer.byteLength(text);
  };
  return {
    hits,
    restore() {
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
      fs.writeSync = originalWriteSync;
    },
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
// A genuine operation rejection (the second file's admission throws its OWN value
// after the first file's real child closed and its loan was released) while the
// first file completed natively: the partial-receipt publication for THAT branch
// must never be able to replace the genuine primary, claim a durable reference for
// a receipt that was never written, or grant cache credit.
//
// `fault`: 'write' | 'rename' | 'none' -- the two real seams of the atomic receipt
// write. `primary`: 'frozen' | 'undefined' | 'zero' -- a falsy genuine primary is
// tracked EXPLICITLY (`escapedSet`), never by truthiness.
async function l2RunNativePublicationFailureCell(t, prefix, { fault, primary, postPersistGetter = false }) {
  const fixture = l2SuiteNativeFixture(t, prefix);
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  fixture.world = base;
  const root = path.join(base, 'world');
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  const firstRel = 'tests-integration/a-native.test.js';
  const secondRel = 'tests-integration/b-genuine.test.js';
  writeFixture(root, firstRel, "require('node:test')('l2 native passing identity', () => {});\n");
  const resultPath = path.join(base, 'source.json');
  const primaries = {
    frozen: Object.freeze(Object.assign(new Error('l2 genuine operation primary'), { code: 'L2_GENUINE_PRIMARY' })),
    undefined: undefined,
    zero: 0,
  };
  const genuine = primaries[primary];
  const { broker, state } = l2CompleteBroker();
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: broker });
  let releaseObserved = null;
  state.onRelease = () => { releaseObserved = { releaseCalls: state.releaseCalls, held: broker.held(), closed: observed.closed }; };
  // The genuine primary: the sibling's admission throws its OWN value, and only
  // after the origin loan's release was really requested -- so this is a LATE
  // genuine operation failure, not an artifact of the fixture's own teardown.
  const bounded = l2SuiteBoundedScheduler(scheduler, {
    broker,
    onAcquire: ({ label }) => (label === secondRel
      ? (async () => {
        await waitFor(() => releaseObserved !== null, { intervalMs: 10, label: 'l2 publication fixture: the origin loan release' });
        throw genuine;
      })()
      : null),
  });
  const { spawnImpl, observed } = l2ObservedSpawn();
  const registry = new ChildProcessRegistry({ registryPath: path.join(root, 'run', 'children.json') });
  const records = [];
  const getter = { reads: 0 };
  const launcher = new TestProcessLauncher({
    scheduler: bounded,
    registry,
    spawnImpl,
    heartbeatIntervalMs: 10,
    resultCache: { lookup: () => null, record: (...args) => records.push(args) },
    onFileComplete(row) {
      if (!postPersistGetter || row.file !== firstRel) return;
      // A hostile post-persist projection on the COMPLETED row. It may never
      // replace the genuine primary, and it may never cost the run its already
      // durable receipt/reference.
      Object.defineProperty(row, 'qualification', {
        configurable: true,
        get() { getter.reads += 1; throw new Error('l2 post-persist qualification getter'); },
      });
    },
  });
  const tempPath = `${resultPath}.${process.pid}.tmp`;
  const originalWriteFileSync = fs.writeFileSync;
  const originalRenameSync = fs.renameSync;
  // Capture ONLY this run's own tagged `[test-result]` reference (production
  // writes it with a synchronous fs.writeSync(1, ...)); every unrelated write is
  // forwarded unchanged, and both seams are restored in the fixture teardown.
  const reference = l2SuiteReferenceCapture();
  if (fault === 'write') {
    fs.writeFileSync = function l2FaultedWriteFileSync(target, ...args) {
      if (target === tempPath) throw Object.assign(new Error('l2 controlled source write EIO'), { code: 'EIO' });
      return originalWriteFileSync.call(this, target, ...args);
    };
  }
  if (fault === 'rename') {
    fs.renameSync = function l2FaultedRenameSync(from, to, ...args) {
      if (from === tempPath && to === resultPath) throw Object.assign(new Error('l2 controlled source rename EIO'), { code: 'EIO' });
      return originalRenameSync.call(this, from, to, ...args);
    };
  }
  const cell = {
    base, root, firstRel, secondRel, resultPath, fault, primary, genuine, records, observed, reference,
    getter, escaped: L2_SUITE_NO_ESCAPE, escapedSet: false, result: null, receipt: null, receiptExisted: false,
    releaseObserved: null, recovery: null, joinProven: false, admissions: bounded.admissions,
  };
  // Registered BEFORE the run, so an early setup/parse failure still restores both
  // interception seams and follows open -> join -> heal -> prove -> remove.
  fixture.add(async () => {
    fs.writeFileSync = originalWriteFileSync;
    fs.renameSync = originalRenameSync;
    reference.restore();
  });
  fixture.add(async () => {
    // Disposal order: cancel every fixture-owned wait, positively join the
    // tracked suite task AND every real child/admission, and only then recover.
    fixture.controller.abort(Object.assign(new Error('l2 fixture teardown'), { code: 'L2_FIXTURE_TEARDOWN' }));
    bounded.cancelAll();
    const joinProblems = [];
    if (!await l2JoinTrackedSuite(fixture, `L2 suite ${prefix}`)) joinProblems.push('the tracked suite task never settled');
    try { await l2JoinActualChildren(observed, `L2 suite ${prefix}`); } catch (error) { joinProblems.push(error.message); }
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
      files: [
        { file: firstRel, resources: ['pure'], attempts: 1, cache: { eligible: true, digest: 'd'.repeat(64) } },
        { file: secondRel, resources: ['pure'], attempts: 1 },
      ],
      baseEnv: inheritedProducerEnv(),
      tree: 'e'.repeat(40),
      artifactDigest: 'f'.repeat(64),
      resultPath,
      finalizeSuite: () => true,
    });
  fixture.pending = pending.then(() => {}, () => {});
  try {
    cell.result = await pending;
  } catch (error) {
    // `escapedSet` is explicit: a falsy genuine primary (undefined / 0) must be
    // distinguishable from "the suite returned normally".
    cell.escapedSet = true;
    cell.escaped = error;
  }
  cell.releaseObserved = releaseObserved;
  cell.receiptExisted = fs.existsSync(resultPath);
  cell.receipt = cell.receiptExisted ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : null;
  await fixture.dispose();
  return cell;
}
// The QUEUED TAIL ADMISSION stage, proved separately from the admission case with an
// explicitly CONTROLLED internal-notification fixture:
//   * the first attempt is a REAL native child that really fails;
//   * a private `_runAttempt` wrapper only CAPTURES the launcher's existing internal
//     `onReleaseFailure` option and delegates to the real `_runAttempt` -- no native
//     receipt is fabricated anywhere;
//   * a FOREIGN blocker claim is acquired on the same real scheduler just before the
//     retry's own acquire, so the real retry admission genuinely queues behind it,
//     and the driver positively observes that queue through the real
//     `scheduler.snapshot().queued`;
//   * the blocker's real same handle then refuses release, and the driver invokes the
//     captured observer to model that notification AT this exact stage.
//
// Both the notification injection and the foreign blocker are CONTROLLED mechanism
// evidence: neither is claimed to be a naturally occurring whole-suite producer path.
// The launcher's default termination/escalation policy, timers and process selection
// are untouched.
test('L2 suite: a real queued tail admission is canceled by the suite\'s own cleanup observer and the first native FAIL survives', async (t) => {
  const fixture = l2SuiteNativeFixture(t, 'l2-suite-queued-tail-');
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'l2-suite-queued-tail-')));
  fixture.world = base;
  const root = path.join(base, 'world');
  fs.mkdirSync(path.join(root, 'tests-integration'), { recursive: true });
  const tailRel = 'tests-integration/tail-native.test.js';
  writeFixture(root, tailRel, "require('node:test')('l2 native failing identity', () => { require('node:assert/strict').fail('l2 queued-tail native failure'); });\n");
  const resultPath = path.join(base, 'source.json');
  const { broker, state } = l2CompleteBroker();
  const { spawnImpl, observed } = l2ObservedSpawn();
  // Per-LABEL refusal: the FOREIGN blocker's own successful-loan release is refused
  // exactly once, so its claim (and the only slot) stays retained and the real retry
  // admission cannot be handed it. Every other release stays ordinary.
  const refusedOnce = new Set();
  let blockerRefusal = null;
  // The FOREIGN blocker is a real claim on the same real scheduler, so it uses the
  // SAME admission-id shape the launcher itself mints (`<owner>:<label>:a<attempt>`)
  // and is parsed by the fixture's own `l2SuiteLabelOf` rather than special-cased. A
  // bare `l2-fixture-blocker:a1` has no owner part, so it is rejected as an
  // unrecognized admission id -- a fixture failure, never a silent steer miss.
  const blockerLabel = 'l2-fixture-blocker';
  const blockerId = `l2-fixture:${blockerLabel}:a1`;
  // Fixture witness: the blocker's real id must parse to EXACTLY the label
  // the labelled broker steers on, exercised before anything depends on it.
  assert.equal(l2SuiteLabelOf(blockerId), blockerLabel);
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
          if (label === blockerLabel && !refusedOnce.has(label)) {
            refusedOnce.add(label);
            blockerRefusal = { label, held: broker.held(), queueLength: scheduler.snapshot().queued.length };
            return false;
          }
          return rawRelease.call(lease);
        },
      };
    },
  };
  const scheduler = new TestResourceScheduler({ maxConcurrent: 1, slotBroker: labeledBroker });
  const bounded = l2SuiteBoundedScheduler(scheduler, { broker });
  const registry = new ChildProcessRegistry({ registryPath: path.join(root, 'run', 'children.json') });
  const records = [];
  const launcher = new TestProcessLauncher({
    scheduler,
    registry,
    spawnImpl,
    heartbeatIntervalMs: 10,
    resultCache: { lookup: () => null, record: (...args) => records.push(args) },
  });
  // Capture the INTERNAL observer exactly as it is handed to a real attempt, and
  // install the foreign blocker immediately before the retry's own admission.
  let captured = null;
  let blocker = null;
  const realRunAttempt = TestProcessLauncher.prototype._runAttempt.bind(launcher);
  const facet = {
    async acquire(request = {}) {
      const label = l2SuiteLabelOf(request.id);
      // Same witness-checked parser as the admission records, so the stage this facet
      // steers on and the stage the cells assert on can never drift apart.
      const attempt = l2SuiteAttemptOf(request.id);
      if (label === tailRel && attempt === 2 && !blocker) {
        blocker = await scheduler.acquire({ id: blockerId, resources: ['pure'] });
        bounded.ops.push('blocker-acquired');
      }
      return bounded.acquire(request);
    },
    snapshot: () => bounded.snapshot(),
    inFlightCount: () => bounded.inFlightCount(),
    retryFailedAdmissions: () => bounded.retryFailedAdmissions(),
    retryFailedReleases: () => bounded.retryFailedReleases(),
  };
  launcher.scheduler = facet;
  launcher._runAttempt = async (options) => {
    if (!captured && typeof options.onReleaseFailure === 'function') {
      captured = { onReleaseFailure: options.onReleaseFailure, cleanupAbortContext: options.cleanupAbortContext };
    }
    return realRunAttempt(options);
  };
  const cell = {
    base, root, tailRel, resultPath, ops: bounded.ops, admissions: bounded.admissions, observed, broker,
    scheduler, records, escaped: L2_SUITE_NO_ESCAPE, result: null, receipt: null, blockerRefusal: null,
    joinProven: false, recovery: null, blockerReceipt: null, observerPresent: false,
  };
  // Disposal order: cancel every fixture-owned wait first, then positively join
  // the tracked suite task / every real child / every admission, and only then heal the
  // blocker on its SAME handle and prove the accounting.
  fixture.add(async () => {
    fixture.controller.abort(Object.assign(new Error('l2 fixture teardown'), { code: 'L2_FIXTURE_TEARDOWN' }));
    bounded.cancelAll();
    const joinProblems = [];
    if (!await l2JoinTrackedSuite(fixture, 'L2 suite queued tail')) joinProblems.push('the tracked suite task never settled');
    try { await l2JoinActualChildren(observed, 'L2 suite queued tail'); } catch (error) { joinProblems.push(error.message); }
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
    files: [{ file: tailRel, resources: ['pure'], attempts: 2, cache: { eligible: true, digest: '9'.repeat(64) } }],
    baseEnv: inheritedProducerEnv(),
    tree: '3'.repeat(40),
    artifactDigest: '4'.repeat(64),
    resultPath,
    finalizeSuite: () => true,
  });
  fixture.pending = pending.then(() => {}, () => {});
  const run = pending.then((value) => { cell.result = value; return value; }, (error) => { cell.escaped = error; throw error; });
  run.catch(() => { /* observed through `cell` */ });
  // Positive observation of the REAL queue: the retry admission is genuinely waiting.
  await waitFor(() => scheduler.snapshot().queued.length === 1, {
    intervalMs: 25, label: 'l2 queued tail: the real retry admission is queued',
  });
  cell.queuedObserved = true;
  // The foreign blocker's real same handle refuses release, and the captured internal
  // observer models that notification at this exact stage.
  cell.blockerReceipt = blocker ? blocker.release() : null;
  cell.blockerRefusal = blockerRefusal;
  cell.observerPresent = Boolean(captured && typeof captured.onReleaseFailure === 'function');
  if (cell.observerPresent) captured.onReleaseFailure();
  // Bounded wait for the SOURCE's own cancellation. If the source never notifies its
  // owner, this fixture's INDEPENDENT controls cancel the queued wait and join it --
  // never awaiting a trapped task before the rescue.
  cell.settledBySource = await l2JoinTrackedSuite(fixture, 'L2 suite queued tail (source)');
  if (!cell.settledBySource) {
    fixture.controller.abort(Object.assign(new Error('l2 fixture rescue'), { code: 'L2_FIXTURE_RESCUE' }));
    bounded.cancelAll();
  }
  await run.catch(() => { /* observed through `cell` */ });
  cell.receipt = fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, 'utf8')) : null;
  await fixture.dispose();
  assert.equal(cell.queuedObserved, true, 'the real retry admission really queued behind the foreign claim');
  assert.equal(cell.blockerReceipt && cell.blockerReceipt.ok, false, 'the blocker\'s real same handle really refused release');
  assert.equal(cell.blockerRefusal.held, 1, 'the blocker still owned the only claim at its refusal');
  assert.equal(cell.blockerRefusal.queueLength, 1, 'the refusal was observed while the real retry admission was queued');
  assert.equal(cell.observerPresent, true, 'the launcher really hands its internal cleanup observer to the attempt (causal on the frozen source)');
  assert.equal(cell.settledBySource, true, 'the suite reached its own terminal state from its cleanup cancellation, without this fixture\'s rescue');
  assert.equal(cell.escaped, L2_SUITE_NO_ESCAPE, 'the suite\'s own cleanup cancellation is not a genuine operation throw');
  assert.ok(cell.result, 'the truthful partial is RETURNED');
  assert.equal(cell.result.verdict, 'FAIL', 'the real first FAIL keeps the suite at FAIL1');
  const row = cell.result.tests.find((entry) => entry.file === tailRel);
  assert.ok(row, 'the failed file keeps its row');
  assert.equal(row.verdict, 'FAIL');
  assert.equal(row.attempts.length, 1, 'no second body was executed for the canceled retry');
  assert.equal(row.attempts[0].verdict, 'FAIL');
  assert.equal(cell.observed.spawns, 1, 'exactly the real first attempt started; the canceled retry started no child');
  assert.equal(cell.observed.closed, true);
  // TWO real admissions carry this label: attempt 1 (granted -- the child that really
  // failed) and attempt 2 (queued behind the foreign blocker, then canceled by the
  // suite). Each is selected by its own explicit attempt identity, so neither fact is
  // read off the other admission.
  const firstAdmission = cell.admissions.find((entry) => entry.label === tailRel && entry.attempt === 1);
  const retryAdmission = cell.admissions.find((entry) => entry.label === tailRel && entry.attempt === 2);
  assert.ok(firstAdmission, 'the real first attempt reached an admission');
  assert.equal(firstAdmission.granted, true, 'the first attempt really held its admitted slot');
  assert.equal(firstAdmission.released, true, 'the first attempt\'s own handle was really released on success');
  assert.equal(firstAdmission.suiteAborted, false, 'the first attempt was admitted before any cleanup cancellation');
  assert.deepEqual(cell.admissions.filter((entry) => entry.label === tailRel).map((entry) => entry.attempt), [1, 2],
    'exactly the two real attempts were admitted, in attempt order');
  assert.ok(retryAdmission, 'the retry really reached an admission');
  assert.match(retryAdmission.id, /:a2$/, 'the retry admission is the attempt-2 identity, not the attempt-1 grant');
  assert.equal(retryAdmission.granted, false, 'the queued retry was never granted a slot');
  assert.equal(retryAdmission.rejected, true, 'the queued retry was really rejected, not left pending');
  assert.equal(retryAdmission.cancelOrigin, 'source', 'the SUITE canceled the queued retry, never this fixture\'s controls');
  assert.equal(retryAdmission.suiteAborted, true, 'the queued retry\'s own request signal was this suite\'s aborted cleanup signal');
  assert.equal(cell.ops.includes(`fixture-bound-cancelled:${tailRel}`), false, 'the fixture cancellation never had to fire');
  assert.deepEqual(cell.records, [], 'no cache/flake/streak credit follows the cleanup cancellation');
  assert.equal(cell.joinProven, true, 'teardown proved the tracked suite, every child and every admission join');
  assert.equal(cell.recovery.ok, true, 'the blocker was reconciled on its SAME handle');
});
test('L2 suite: a publication failure inside the rejected-operation partial branch never replaces the genuine primary or claims a durable reference', async (t) => {
  // Coverage: BOTH real atomic-write seams, and a falsy genuine primary tracked
  // explicitly (never by truthiness).
  for (const fault of ['write', 'rename']) {
    for (const primary of ['frozen', 'undefined', 'zero']) {
      await t.test(`L2 suite: a source ${fault} EIO with a ${primary} genuine primary rethrows that exact value, claims no reference and grants no cache credit`, async (st) => {
        const cell = await l2RunNativePublicationFailureCell(st, `l2-suite-pub-${fault}-${primary}-`, { fault, primary });
        assert.equal(cell.escapedSet, true, 'the genuine primary really escaped; the suite did not return a receipt');
        assert.equal(Object.is(cell.escaped, cell.genuine), true, 'the EXACT genuine operation value escapes, never the write failure');
        if (primary === 'frozen') assert.equal(Object.isFrozen(cell.escaped), true);
        assert.equal(cell.receiptExisted, false, 'a failed publication leaves no receipt behind');
        assert.deepEqual(cell.reference.hits, [], 'no durable reference may be claimed for a receipt that was never written');
        assert.deepEqual(cell.records, [], 'a failed publication grants no cache credit');
        assert.equal(cell.observed.spawns, 1);
        assert.equal(cell.observed.closed, true);
        assert.equal(cell.releaseObserved.held, 1, 'the origin loan was still held when its release was refused');
        assert.equal(cell.recovery.ok, true, 'teardown heals the same handle');
        assert.equal(cell.joinProven, true, 'teardown positively proved the real child join and the host accounting');
      });
    }
  }

  await t.test('L2 suite: a post-persist qualification getter cannot replace the primary and preserves the real durable reference', async (st) => {
    const cell = await l2RunNativePublicationFailureCell(st, 'l2-suite-pub-getter-', { fault: 'none', primary: 'frozen', postPersistGetter: true });
    assert.equal(cell.escapedSet, true);
    assert.equal(cell.escaped, cell.genuine, 'a post-persist projection failure never replaces the genuine primary');
    assert.equal(Object.isFrozen(cell.escaped), true);
    assert.equal(cell.receiptExisted, true, 'the receipt was really persisted before the hostile projection');
    assert.deepEqual(cell.receipt.tests.map((row) => row.file), [cell.firstRel], 'the completed native row is retained in the durable receipt');
    assert.equal(cell.receipt.tests[0].attempts[0].verdict, 'PASS');
    assert.deepEqual(cell.reference.hits, [`[test-result] ${cell.resultPath}\n`],
      'the durable reference names the receipt that really exists');
    assert.deepEqual(cell.records, [], 'the hostile projection grants no cache credit either');
    assert.equal(cell.getter.reads >= 1, true, 'the hostile projection was really reached, so the containment is not vacuous');
    assert.equal(cell.observed.spawns, 1);
    assert.equal(cell.joinProven, true);
  });
});
