'use strict';
const S = require('../state');
const pr1Modules = require('./03-r1-modules');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const L2_SUITE_CLEANUP_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_RELEASE_CLEANUP';
const L2_DEADLINE_A_HELD = 'tests/a-held.test.js';
const L2_DEADLINE_B_ORIGIN = 'tests/b-origin.test.js';
const L2_DEADLINE_A_HELD_MS = 61_001;
const L2_DEADLINE_B_ORIGIN_MS = 62_001;



// `releaseOutcome`:
//   'refuse' -> the handed-off lease's release() returns an explicit false
//   'throw'  -> the handed-off lease's release() throws the distinct secondary Error
//   'success' -> the handed-off lease's release() completes positively
// `releaseReceiptFactory` (test-only, optional): when present, the handed-off
// lease's release() returns exactly what this factory returns, so ONE case can
// feed the launcher a hostile/malformed raw receipt on the ordinary
// (non-throwing, non-refusing) path without any real scheduler. Only the existing
// `release() -> raw receipt` seam is used; no production knob and no new receipt
// contract is introduced.
// `sentinelKind` selects the EXACT value the controlled bundle-manifest
// operation throws, so a falsy original is a real case rather than an untested
// comment. `spawnThrow` moves the controlled failure from the pre-spawn setup
// step to the synchronous spawn call itself (a genuine spawn throw has NO
// returned child and keeps its ordinary receipt/error path).
function l2PrimarySetupRig({ releaseOutcome = 'refuse', sentinelKind = 'frozen', spawnThrow = null, releaseReceiptFactory = null } = {}) {
  const sentinels = {
    frozen: Object.freeze(Object.assign(new Error('l2 synthetic outer setup sentinel'), { code: 'L2_SETUP_SENTINEL' })),
    null: null,
    undefined: undefined,
    zero: 0,
  };
  const thrown = sentinels[sentinelKind];
  const cleanupError = Object.assign(new Error('l2 synthetic secondary cleanup failure'), { code: 'L2_SECONDARY_CLEANUP' });
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-launcher-primary-'));
  const runRoot = path.join(world, 'run');
  fs.mkdirSync(runRoot);
  const calls = { release: 0, spawned: 0, ps: 0, idle: 0 };
  // A COMPLETE in-memory registry double, injected through the launcher's EXISTING
  // `registry` constructor option. It implements every member the launcher actually
  // reads on this path (register / markSpawned / heartbeat / finish, plus the
  // snapshot the caller's partial-receipt path reads), and its counters are the
  // proof that the attempt's own registry calls went to THIS double -- i.e. that
  // `this.registry ||` short-circuited the `new ChildProcessRegistry(...)` branch
  // (and therefore its real `ps` identity probe) on a path that is meant to be pure.
  const registryCalls = { register: 0, markSpawned: 0, heartbeat: 0, finish: 0, snapshot: 0 };
  const registryRows = new Map();
  const registry = {
    register(row) { registryCalls.register += 1; registryRows.set(row.id, { ...row, state: 'registered', pid: null }); },
    markSpawned(id, pid) { registryCalls.markSpawned += 1; const row = registryRows.get(id); if (row) { row.state = 'running'; row.pid = pid; } },
    heartbeat(id) { registryCalls.heartbeat += 1; return registryRows.has(id); },
    finish(id, terminal = {}) { registryCalls.finish += 1; const row = registryRows.get(id); if (row) Object.assign(row, terminal, { state: 'finished' }); },
    snapshot() {
      registryCalls.snapshot += 1;
      return { generation: 'l2-primary-generation', ownerPid: process.pid, ownerStart: 'l2-primary-owner-start', children: [...registryRows.values()].map((row) => ({ ...row })) };
    },
  };
  const lease = {
    leaseId: 'l2-primary-lease',
    id: 'l2-primary',
    resources: Object.freeze(['pure']),
    tokens: Object.freeze([]),
    ports: Object.freeze([]),
    acquiredAt: '2026-10-15T00:00:00.000Z',
    queueWaitMs: 0,
    resource: null,
    reservationDescriptor: null,
    release() {
      calls.release += 1;
      if (releaseOutcome === 'throw') throw cleanupError;
      if (releaseOutcome === 'refuse') return false;
      if (releaseReceiptFactory) return releaseReceiptFactory();
      return { ok: true, alreadyReleased: false, leaseId: 'l2-primary-lease' };
    },
  };
  const fsImpl = Object.create(fs);
  fsImpl.mkdirSync = (target, ...rest) => {
    // The controlled bundle-manifest operation: AFTER the real lease grant and
    // BEFORE any spawn. Throwing the exact intended sentinel is what makes this a
    // genuine outer-body setup failure instead of an accidental missing-method
    // TypeError -- an incomplete rig must not be able to "pass" by throwing first.
    if (spawnThrow === null && String(target).includes(path.join('run', 'bundles'))) throw thrown;
    return fs.mkdirSync(target, ...rest);
  };
  const launcher = new S.LogicalPublicationLauncher({
    scheduler: {
      async acquire() { return lease; },
      snapshot: () => ({ active: [], queued: [] }),
      inFlightCount: () => 0,
      retryFailedAdmissions: () => ({ ok: true, pending: [] }),
      retryFailedReleases: () => ({ ok: true, pending: [] }),
    },
    registry,
    fsImpl,
    // BOTH cached host samplers are injected, so no hidden `ps` (or idle sample)
    // can execute on this pure path.
    execFileImpl(file, args, options, callback) {
      calls.ps += 1;
      setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n'));
      return { on() { /* the double is not a ChildProcess */ } };
    },
    sampleIdleCoresImpl: async () => { calls.idle += 1; return 9; },
    loadavgImpl: () => [0, 0, 0],
    spawnImpl() {
      calls.spawned += 1;
      if (spawnThrow !== null) throw spawnThrow;
      throw new Error('l2 primary: no child may be spawned on this path');
    },
  });
  return { world, runRoot, calls, registryCalls, lease, thrown, cleanupError, launcher, sentinels };
}

async function l2RunPrimarySetupCase({ releaseOutcome, sentinelKind }) {
  return l2RunPrimaryRig(l2PrimarySetupRig({ releaseOutcome, sentinelKind }));
}

async function l2RunPrimaryRig(rig) {
  let escaped = S.L2_PRIMARY_NO_THROW;
  let registryFileExists = null;
  try {
    await rig.launcher._runAttempt({
      project: 'ctm', rootDir: rig.world, runRoot: rig.runRoot, outputRoot: rig.runRoot, lane: 'unit', mode: 'development',
      fileSpec: { bundle: { id: 'l2-primary-bundle', files: ['tests/l2-primary-a.test.js'] } },
      attempt: 1, fileTimeoutMs: 30_000, processTimeoutMs: 32_000,
      baseEnv: { PATH: process.env.PATH }, quarantineIndex: null, signal: null, suiteId: 'l2-launcher-primary',
    }).then(
      (receipt) => { escaped = { l2UnexpectedReceipt: receipt }; },
      (error) => { escaped = error; },
    );
    // Observed while the world still exists: the REAL ChildProcessRegistry writes
    // its children.json in the constructor, so its absence is a second, direct
    // proof that the real registry was never constructed on this pure path.
    registryFileExists = fs.existsSync(path.join(rig.runRoot, 'children.json'));
  } finally {
    fs.rmSync(rig.world, { recursive: true, force: true });
  }
  return { ...rig, escaped, registryFileExists };
}

// `suiteId:bundle:<id>:a1` / `suiteId:<relFile>:a1` -> `bundle:<id>` / `<relFile>`.
// Deliberately REGEXP-FREE (a label that silently fails to match its steer/release
// key would turn every cell below into a fixture artifact), and deliberately LOUD:
// an id this fixture does not understand is a fixture error, never a miss.
function l2SuiteLabelOf(id) {
  const raw = String(id);
  const parts = raw.split(':');
  const attemptToken = parts.pop();
  // After the attempt token is removed, an ORDINARY id (`<suiteId>:<relFile>:a1`)
  // has exactly TWO parts and a bundle id (`<suiteId>:bundle:<bundleId>:a1`) has
  // THREE. Requiring three here rejected every ordinary id outright.
  if (parts.length < 2 || !/^a[0-9]+$/.test(String(attemptToken))) {
    throw new Error(`l2 suite fixture: unrecognized admission id ${JSON.stringify(raw)}`);
  }
  parts.shift(); // the per-suite prefix
  const label = parts.join(':');
  if (!label) throw new Error(`l2 suite fixture: empty admission label in ${JSON.stringify(raw)}`);
  return label;
}

// The REAL scheduler's own queued-abort shape
// (bin/test-resource-scheduler.js acquire()'s onAbort):
// a still-queued request is rejected with an Error whose NAME is AbortError.
function l2SuiteAdmissionAbortError() {
  const error = new Error('test resource admission aborted');
  error.name = 'AbortError';
  return error;
}

// Complete, real TAP: `classifyHarnessAttribution` requires ONE declared plan,
// exactly one depth-0 record per declared test, and the full summary footer AFTER
// the plan line -- anything less is a harness attribution, not a verdict.
function l2SuiteTap({ failing = false } = {}) {
  return [
    failing ? 'not ok 1 - l2 native failure' : 'ok 1 - l2 native pass',
    '1..1',
    '# tests 1',
    '# suites 0',
    `# pass ${failing ? 0 : 1}`,
    `# fail ${failing ? 1 : 0}`,
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms 1.5',
    '',
  ].join('\n');
}

function l2SuiteWorld(files = []) {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-suite-'));
  const runRoot = path.join(world, 'run');
  fs.mkdirSync(runRoot);
  for (const rel of files) {
    const target = path.join(world, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `'use strict';\n// l2 controlled suite input: ${rel}\n`);
  }
  return { world, runRoot };
}

// A COMPLETE in-memory registry double, injected through the launcher's EXISTING
// `registry` constructor option. Its counters are the proof that the launcher's
// own registry reads went here -- i.e. that `this.registry ||` short-circuited the
// `new ChildProcessRegistry(...)` branch (and therefore its real `ps` identity
// probe) on every path below. `snapshot` may be overridden so a cell can poison
// exactly the call the partial-receipt branch performs.
function l2SuiteRegistryDouble({ snapshot } = {}) {
  const calls = { register: 0, markSpawned: 0, heartbeat: 0, finish: 0, snapshot: 0 };
  const rows = new Map();
  return {
    calls,
    register(row) { calls.register += 1; rows.set(row.id, { ...row, state: 'registered', pid: null }); },
    markSpawned(id, pid) { calls.markSpawned += 1; const row = rows.get(id); if (row) { row.state = 'running'; row.pid = pid; } },
    heartbeat(id) { calls.heartbeat += 1; return rows.has(id); },
    finish(id, terminal = {}) { calls.finish += 1; const row = rows.get(id); if (row) Object.assign(row, terminal, { state: 'finished' }); },
    snapshot() {
      calls.snapshot += 1;
      if (typeof snapshot === 'function') return snapshot();
      return {
        generation: 'l2-suite-generation', ownerPid: process.pid, ownerStart: 'l2-suite-owner-start',
        children: [...rows.values()].map((row) => ({ ...row })),
      };
    },
  };
}

// `releaseFor(label, callIndex)`: 'success' | 'refuse' | 'throw'.
// `steer[label]`: 'abort' | 'throw' -- the admission of a QUEUED sibling, which
// proceeds only after the test opens the release gate, so its ordering against the
// origin loan's own release is deterministic rather than a wall-clock coincidence.
// `reconciliation.{admissions,releases}` and `snapshot` steer the two recovery
// collections and the projection a "later healthy read" would show.
function l2SuiteRig({
  files = ['tests/a-first.test.js'],
  releaseFor = () => 'success',
  failingFor = () => false,
  steer = {},
  steerErrors = {},
  reconciliation = {},
  snapshot = null,
  cacheHit = false,
  finalizeSuite,
  onFileComplete,
  registrySnapshot,
  // An explicit fixture control for a child that must STAY outstanding while
  // an earlier genuine rejection is already known. Keyed by the child's own label
  // (the relative file for a single, `bundle:<id>` for a bundle).
  hold = {},
  // Per-file attempt budget (the suite's own retry policy needs `attempts: 2` for a
  // file whose first attempt really failed).
  attemptsFor = {},
  launcherOptions = {},
} = {}) {
  const { world, runRoot } = l2SuiteWorld(files);
  const ops = [];
  const records = [];
  const children = [];
  const controls = new Map();
  const leases = [];
  const spawnFiles = [];
  const steerSeen = new Set();
  const rigState = { held: 0, grants: 0 };
  const rig = {
    world, runRoot, ops, records, children, controls, leases, spawnFiles, rigState,
    healing: false, disposed: false, pending: null,
    resultPath: path.join(runRoot, ...S.CTM_UNIT_RESULT_RELATIVE_PATH),
  };
  const rawCleanupError = Object.assign(new Error('l2 raw cleanup boom'), {
    code: 'L2_RAW_CLEANUP',
    argv: ['--l2-secret-argv'],
    env: { L2_SECRET_ENV: 'l2-secret-env' },
    claim: { leaseId: 'l2-claim-descriptor' },
  });
  let releaseSettled = false;
  let releaseResolve;
  const releaseRequested = new Promise((resolve) => { releaseResolve = resolve; });
  const releaseGate = { open() { this.openNow = true; if (this.resolve) this.resolve(); } };
  releaseGate.promise = new Promise((resolve) => { releaseGate.resolve = resolve; if (releaseGate.openNow) resolve(); });
  const state = rigState;
  const registry = l2SuiteRegistryDouble({ snapshot: registrySnapshot });
  const scheduler = {
    async acquire(request = {}) {
      const label = l2SuiteLabelOf(request.id);
      ops.push(`acquire:${label}`);
      if (steer[label]) {
        steerSeen.add(label);
        // A queued sibling: it waits for the test's OWN gate, so its ordering
        // against the origin loan's release is deterministic rather than a
        // wall-clock coincidence. `aborted=` records whether THIS suite's own
        // cleanup cancellation really reached the signal the launcher passed --
        // the required fact is observed, never assumed.
        await (releaseGate.openNow ? Promise.resolve() : releaseGate.promise);
        ops.push(`goto:${label}:aborted=${request.signal?.aborted === true}`);
        // The REAL scheduler's contract: a still-queued request whose signal is
        // already aborted is rejected with the standard AbortError; a request whose
        // signal the launcher never aborted is an ORDINARY admission (so a missing
        // cleanup cancellation shows up as a granted sibling row, not as a
        // fixture-injected failure).
        if (steer[label] === 'abort' && request.signal?.aborted) throw l2SuiteAdmissionAbortError();
        if (steer[label] === 'throw') throw steerErrors[label];
      }
      // Mirrors the real scheduler: an ALREADY-aborted signal never gets a grant.
      // The recorded fact is what a cell asserts on -- it is the SUITE's own
      // cancellation reaching this admission, not this fixture's opinion of it.
      ops.push(`admission:${label}:aborted=${request.signal?.aborted === true}`);
      if (request.signal?.aborted) throw l2SuiteAdmissionAbortError();
      if (state.held >= 1 && !steer[label]) {
        throw new Error(`l2 suite fixture: unexpected host-slot queueing for ${label}`);
      }
      state.held += 1;
      state.grants += 1;
      const leaseId = `l2-lease-${state.grants}`;
      let calls = 0;
      const lease = {
        leaseId,
        id: String(request.id),
        resources: Object.freeze([...(request.resources || ['pure'])]),
        tokens: Object.freeze([]),
        ports: Object.freeze([]),
        acquiredAt: '2026-10-16T00:00:00.000Z',
        queueWaitMs: 0,
        resource: null,
        reservationDescriptor: null,
        release: () => {
          calls += 1;
          ops.push(`release:${label}`);
          // `rig.healing` is the fixture's own teardown switch: after the suite has
          // terminal-settled, the deliberate fault is repaired and the SAME handle is
          // retried exactly once, so a modelled claim is reconciled by the fixture
          // rather than abandoned.
          const behavior = rig.healing ? 'success' : releaseFor(label, calls);
          if (!releaseSettled) { releaseSettled = true; releaseResolve({ label, calls, behavior }); }
          if (behavior === 'throw') throw rawCleanupError;
          if (behavior === 'refuse') return false;
          state.held = Math.max(0, state.held - 1);
          lease.__l2Released = true;
          return { ok: true, alreadyReleased: false, leaseId };
        },
      };
      leases.push(lease);
      return lease;
    },
    snapshot: () => (typeof snapshot === 'function' ? snapshot() : { active: [], queued: [] }),
    inFlightCount: () => state.held,
    retryFailedAdmissions: () => {
      ops.push('retry-admissions');
      return typeof reconciliation.admissions === 'function' ? reconciliation.admissions() : { ok: true, pending: [] };
    },
    retryFailedReleases: () => {
      ops.push('retry-releases');
      return typeof reconciliation.releases === 'function' ? reconciliation.releases() : { ok: true, pending: [] };
    },
  };
  const launcher = new S.LogicalPublicationLauncher({
    scheduler,
    registry,
    heartbeatIntervalMs: 5,
    execFileImpl(file, args, options, callback) { ops.push('ps'); setImmediate(() => callback(null, '')); return { on() { /* not a ChildProcess */ } }; },
    sampleIdleCoresImpl: async () => 9,
    loadavgImpl: () => [0, 0, 0],
    resultCache: {
      lookup(digest, options = {}) {
        if (!cacheHit || !files.includes(options.file)) return null;
        const source = pr1Modules.writeSyntheticCacheSource(world, {
          file: options.file, digest, tree: S.LOGICAL_PUBLICATION_TREE,
        });
        return pr1Modules.ownedCacheLookup([], source, {
          file: options.file, digest, tree: S.LOGICAL_PUBLICATION_TREE,
        })(digest, options);
      },
      record: (...args) => { ops.push('publish'); records.push(args); },
    },
    ...(onFileComplete ? { onFileComplete } : {}),
    spawnImpl(command, args) {
      const file = String(args[args.length - 1]);
      ops.push(`spawn:${file}`);
      spawnFiles.push(file);
      const failing = failingFor(file);
      const child = new S.EventEmitter();
      // Non-signallable by construction: see L2_SUITE_MODELED_CHILD_PID above. The
      // launcher's own abort path calls the real safeKillTree/process.kill with this
      // value, so a positive fake pid here would be a real host-side signal.
      child.pid = S.L2_SUITE_MODELED_CHILD_PID;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new S.EventEmitter();
      child.stderr = new S.EventEmitter();
      const record = {
        file,
        child,
        closed: false,
        close() {
          if (record.closed) return false;
          record.closed = true;
          child.stdout.emit('data', l2SuiteTap({ failing }));
          child.exitCode = failing ? 1 : 0;
          child.emit('close', failing ? 1 : 0, null);
          return true;
        },
      };
      children.push(record);
      const heldLabel = Object.keys(hold).find((key) => file.includes(key));
      if (heldLabel) {
        // A HELD modelled child: it stays outstanding until the test (or the
        // fixture's own teardown) opens its control, so a cell can prove the suite
        // did not settle past a live child.
        record.release = () => record.close();
        controls.set(heldLabel, record);
      } else {
        setImmediate(() => {
          // Emitted on the NEXT tick, so the launcher's own close/error fence is
          // already installed before any lifecycle fact exists.
          record.close();
        });
      }
      return child;
    },
    ...launcherOptions,
  });
  const specs = files.map((rel, index) => ({
    file: rel,
    resources: ['pure'],
    attempts: attemptsFor[rel] || 1,
    cache: { eligible: true, digest: String(index + 1).repeat(64).slice(0, 64) },
  }));
  // Fixture witness 1: the label derivation is exercised against BOTH real id
  // shapes before any cell relies on it, so a parser regression can never silently
  // turn steering/release keys into no-ops.
  assert.equal(l2SuiteLabelOf('suite-x:tests/a.test.js:a1'), 'tests/a.test.js');
  assert.equal(l2SuiteLabelOf('suite-x:bundle:l2-bundle:a2'), 'bundle:l2-bundle');
  return Object.assign(rig, {
    specs, rawCleanupError, registry, launcher, releaseRequested, releaseGate, steerSeen,
    // A steer/release key that never reached the scheduler would silently turn a
    // cell into a no-op. The request is registered here (before the run, when
    // nothing can have been seen yet) and VERIFIED against the real acquisition
    // facts once the suite is terminal -- never in the same tick it was requested.
    assertSteerObserved() { rig.steerCheckRequested = true; },
    verifySteerObserved() {
      const missed = Object.keys(steer).filter((key) => !steerSeen.has(key));
      assert.deepEqual(missed, [], `every steered label must really reach the scheduler (missed: ${missed.join(', ')})`);
      const unknown = [...steerSeen].filter((key) => !files.some((rel) => rel === key) && !key.startsWith('bundle:'));
      assert.deepEqual(unknown, [], `every steered label must name a planned unit (unknown: ${unknown.join(', ')})`);
    },
  });
}

// Fixture teardown ownership: in this exact order --
// open every control (so a task parked on a gate can reach its own finally), join
// the tracked suite task with a BOUNDED poll, verify every modelled child closed --
// and then STOP if that join was not positively proven: no claim is healed, nothing
// is released, and the private world is retained for inspection. Only after the
// join is proven are the modelled claims reconciled on their SAME handles and the
// world removed. Idempotent, and safe to call from `t.after()` even when the test
// failed before it ever started the suite.
async function l2SuiteTeardown(rig) {
  if (rig.disposed) return;
  rig.disposed = true;
  const problems = [];
  // 1. Controls first: a body waiting on a gate must be able to reach its finally.
  rig.releaseGate.open();
  for (const record of rig.controls.values()) record.close();
  for (const record of rig.children) record.close();
  // 2. Join the tracked suite task. An UNKNOWN join stops recovery here.
  if (rig.pending) {
    let settled = false;
    rig.pending.then(() => { settled = true; }, () => { settled = true; });
    try {
      await S.l2SuiteWaitFor(() => settled, { intervalMs: 10, label: `l2 suite teardown (${rig.world})` });
    } catch {
      problems.push('the tracked suite task never settled');
    }
  }
  const openChildren = rig.children.filter((record) => !record.closed);
  if (openChildren.length) problems.push(`modelled children still open: ${openChildren.map((row) => row.file).join(', ')}`);
  if (problems.length) {
    throw new Error(`l2 suite fixture teardown: join unproven, recovery STOPPED (${problems.join(' | ')}); world preserved at ${rig.world}`);
  }
  // 3. Only now: reconcile the modelled claims on their SAME handles.
  rig.healing = true;
  for (const lease of rig.leases) {
    if (lease.__l2Released) continue;
    try { lease.release(); } catch (error) { problems.push(`same-handle release threw: ${error.message}`); }
  }
  if (rig.rigState.held !== 0) problems.push(`modelled claims still held: ${rig.rigState.held}`);
  if (problems.length) {
    throw new Error(`l2 suite fixture teardown incomplete (${problems.join(' | ')}); world preserved at ${rig.world}`);
  }
  fs.rmSync(rig.world, { recursive: true, force: true });
}

// Register the fixture teardown immediately, so an early setup/assertion failure
// follows the same open -> join -> reconcile -> remove order as a normal exit.
function l2SuiteFixture(t, rig) {
  t.after(() => l2SuiteTeardown(rig));
  return rig;
}

async function l2RunSuite(rig, { suite = {}, awaitRelease = true } = {}) {
  if (!awaitRelease) rig.releaseGate.open();
  const outcome = { escaped: S.L2_SUITE_NO_SETTLEMENT, result: null, receipt: null };
  const pending = rig.launcher.runSuite({
    project: 'ctm', rootDir: rig.world, runRoot: rig.runRoot, lane: 'unit',
    tree: S.L2_SUITE_TREE, files: rig.specs, ...suite,
  }).then((result) => { outcome.result = result; return result; }, (error) => { outcome.escaped = error; throw error; });
  rig.pending = pending.catch(() => { /* observed through `outcome` */ });
  if (awaitRelease) {
    // Race the origin loan's own release against the suite's OWN terminal state:
    // a fixture that waits only for `releaseRequested` would hang forever on any
    // path that never reaches a release (an early genuine failure, a refused
    // admission), which is exactly the RED this block must report instead of
    // stalling the file.
    try { await Promise.race([rig.releaseRequested, rig.pending]); } finally { rig.releaseGate.open(); }
  }
  await pending.catch(() => { /* observed through `outcome` */ });
  outcome.receipt = fs.existsSync(rig.resultPath) ? JSON.parse(fs.readFileSync(rig.resultPath, 'utf8')) : null;
  if (rig.steerCheckRequested) rig.verifySteerObserved();
  return outcome;
}

function l2CountOp(ops, name) {
  return ops.filter((op) => op === name).length;
}

// The frozen order, asserted identically in every publication branch: the
// failed-admission reconciliation precedes the failed-release reconciliation, both
// precede the adapter's own finalizeSuite, and none of them is repeated.
function l2AssertBoundaryOrder(rig, { receiptExistedAtFinalize, expectPublish }) {
  assert.equal(l2CountOp(rig.ops, 'retry-admissions'), 1, 'the boundary reconciles pending failed ADMISSIONS exactly once');
  assert.equal(l2CountOp(rig.ops, 'retry-releases'), 1, 'the boundary reconciles pending failed RELEASES exactly once, on the same boundary');
  assert.equal(l2CountOp(rig.ops, 'finalize'), 1, 'the adapter finalization runs exactly once');
  const admissions = rig.ops.indexOf('retry-admissions');
  const releases = rig.ops.indexOf('retry-releases');
  const finalize = rig.ops.indexOf('finalize');
  assert.ok(admissions < releases, 'failed admissions are reconciled BEFORE failed releases');
  assert.ok(releases < finalize, 'both recovery collections settle BEFORE the adapter finalization');
  assert.equal(receiptExistedAtFinalize, false, 'the boundary is observed before any receipt is persisted');
  assert.equal(l2CountOp(rig.ops, 'publish') > 0, expectPublish, 'cache publication happens only after the boundary (and only when it is proven)');
}

// The CAPABILITY/AVAILABILITY boundary for the scheduler's additive
// release-recovery contract. Once this suite's own release really failed -- or its
// retained release authority cannot be RULED OUT -- an absent or unreadable additive
// capability is cleanup UNCERTAINTY, never a fabricated operation primary: the
// truthful partial is RETURNED INCONCLUSIVE with the fixed safe evidence, and no
// cache credit follows. Nothing raw from the secondary fault may reach the receipt.
function l2AssertCleanupOnlyReturn(rig, outcome, { rawTexts = [] } = {}) {
  assert.equal(outcome.escaped, S.L2_SUITE_NO_SETTLEMENT, 'cleanup uncertainty is RETURNED, never thrown as an operation primary');
  assert.equal(outcome.result.verdict, 'INCONCLUSIVE', 'unprovable cleanup authority never becomes green and never an assertion FAIL');
  assert.ok(outcome.receipt, 'the truthful partial receipt is persisted');
  assert.equal(outcome.receipt.verdict, 'INCONCLUSIVE');
  assert.equal(outcome.receipt.admissionFailure.code, L2_SUITE_CLEANUP_CODE, 'the fixed safe cleanup evidence is used');
  assert.equal(outcome.receipt.admissionFailure.details, null, 'the fixed evidence carries no details payload');
  assert.equal(outcome.receipt.harnessFailure, undefined, 'no raw secondary fault is projected as a harness failure');
  assert.equal(outcome.result.tests[0].attempts[0].verdict, 'PASS', 'the real native attempt fact survives untouched');
  assert.equal(l2CountOp(rig.ops, 'publish'), 0, 'unproven cleanup authority grants no cache credit');
  const serialized = JSON.stringify(outcome.receipt);
  for (const raw of rawTexts) {
    assert.equal(serialized.includes(raw), false, `no raw secondary fault text (${raw}) may reach the receipt`);
  }
}

// Fan-in teardown ownership: the two bundle
// fan-in cells below keep a modelled NESTED task outstanding ON PURPOSE -- that held
// sibling is their discriminator that the wrapper did not reject early -- so their
// teardown has to be an explicit, ordered, POSITIVELY PROVEN join, in exactly this
// order:
//   1. open EVERY held control, so a nested task parked on its gate can reach its own
//      finally (never a fake early close, never a fabricated settle);
//   2. positively join EVERY task the cell modelled -- the suite task AND each nested
//      task -- with the sanctioned BOUNDED condition poll (never a fixed sleep, never
//      an unbounded await, never a performance assertion);
//   3. and only then remove the private world.
// An unproven join (a hung nested task, a wrapper that never settles) RETAINS the
// world and fails the cell visibly: nothing is healed, no claim is reconciled and no
// path is deleted while modelled work could still be running. Idempotent, and
// registered the moment it exists so an early setup/assertion failure follows the
// same order.
function l2FanInFixture(t, prefix) {
  const { world, runRoot } = l2SuiteWorld([]);
  const heldControls = new Set();
  const tracked = [];
  const fixture = {
    world,
    runRoot,
    disposed: false,
    // A held control: the modelled nested task stays outstanding until `open()`.
    hold() {
      let open = () => {};
      const promise = new Promise((resolve) => { open = resolve; });
      heldControls.add(open);
      return { promise, open: () => open() };
    },
    // Track a modelled task the MOMENT it exists. The tracked (derived) promise
    // observes BOTH outcomes, so a task nobody is awaiting any more can never surface
    // as an unhandled rejection, while the caller still receives the original task.
    track(label, task) {
      const observed = Promise.resolve(task).then(() => {}, () => {});
      tracked.push({ label, observed });
      return task;
    },
    // Bounded, positive join of every tracked task. Returns the labels that did NOT
    // settle in time; the caller decides whether that is a failure. Never opens a
    // control (the caller owns that order) and never heals anything.
    async joinTracked({ timeoutMs = 10_000 } = {}) {
      const unproven = [];
      for (const entry of tracked) {
        let settled = false;
        entry.observed.then(() => { settled = true; });
        try {
          await S.l2SuiteWaitFor(() => settled, {
            timeoutMs, intervalMs: 10, label: `l2 fan-in join: ${prefix} (${entry.label})`,
          });
        } catch {
          unproven.push(entry.label);
        }
      }
      return unproven;
    },
    async dispose() {
      if (fixture.disposed) return;
      fixture.disposed = true;
      // 1. Every held control opens FIRST, in every path (pass or fail).
      for (const open of heldControls) open();
      // 2. Then the join must be proven before anything is deleted.
      const unproven = await fixture.joinTracked();
      if (unproven.length) {
        throw new Error(`l2 fan-in fixture teardown: join unproven for ${unproven.join(', ')}; world preserved at ${world}`);
      }
      // 3. Only now is the private world removed.
      fs.rmSync(world, { recursive: true, force: true });
    },
  };
  t.after(() => fixture.dispose());
  return fixture;
}

// Cache authority is FINITE and DERIVED, never a blanket
// suppression. In this parent the earlier native A row is INDEPENDENT of the later B
// admission failure, so once the safe metadata projection and the durable partial
// really land, A keeps its EXISTING HA3a eligibility: zero records exactly when no
// durable qualified matching row exists, and otherwise exactly that A record -- with
// its matching persisted source row. A failed B admission may never earn credit. The
// predicate below mirrors the launcher's own publication gate for A (qualified,
// single-attempt PASS row), so a legitimate change in A's qualification changes the
// expectation with it instead of becoming a fabricated failure.
function l2AssertIndependentCacheAuthority(rig, outcome, aFile = 'tests/a-first.test.js', bFile = 'tests/b-second.test.js') {
  const aSpec = rig.specs.find((spec) => spec.file === aFile);
  assert.ok(aSpec, `cache authority: the fixture really planned ${aFile}`);
  const persistedA = outcome.receipt ? outcome.receipt.tests.find((row) => row.file === aFile) : null;
  const aQualified = Boolean(persistedA)
    && persistedA.qualification === undefined
    && persistedA.verdict === 'PASS'
    && Array.isArray(persistedA.attempts)
    && persistedA.attempts.length === 1;
  assert.equal(rig.records.length, aQualified ? 1 : 0,
    'cache credit exists exactly when the durable partial really carries A\'s qualified row -- never blanket-suppressed, and never granted to the failed B admission');
  for (const [digest, record] of rig.records) {
    assert.equal(record.file, aFile, `only the independent ${aFile} row may ever be recorded`);
    assert.equal(record.file === bFile, false, 'a failed B admission never earns cache credit');
    assert.equal(digest, aSpec.cache.digest, 'the record carries A\'s own staged digest');
    assert.equal(record.receiptPath, rig.resultPath, 'the record names the durable receipt it was persisted to');
    assert.equal(record.tree, S.L2_SUITE_TREE, 'the record keeps the run\'s own tree identity');
    assert.equal(record.verdict, persistedA.verdict, 'the record matches the persisted source row it names');
    assert.deepEqual(Object.keys(record).sort(), ['file', 'receiptPath', 'recordedAt', 'tree', 'verdict'],
      'the record keeps the existing l2 rig cache output format');
  }
}

async function l2RunDeadlineOrderCase(st, { deadlineFirst }) {
  const completedRows = [];
  const rig = l2SuiteFixture(st, l2SuiteRig({
    files: [L2_DEADLINE_A_HELD, L2_DEADLINE_B_ORIGIN],
    hold: { 'a-held': true, 'b-origin': true },
    // The rig's own `state.held >= 1 && !steer[label]` guard is its queued-sibling
    // DETECTOR, not a scheduler failure: steering BOTH labels is how this rig admits
    // the modelled two-loan scenario in either dispatch order.
    steer: { [L2_DEADLINE_A_HELD]: 'allow', [L2_DEADLINE_B_ORIGIN]: 'allow' },
    // ONLY b-origin's own successful-loan release is refused; a-held's succeeds.
    releaseFor: (label) => (label === L2_DEADLINE_B_ORIGIN ? 'refuse' : 'success'),
    // The raw completed rows, captured through the EXISTING option, so the source's
    // own receipt facts can be witnessed even for a row the suite later filters out.
    onFileComplete: (row) => { completedRows.push(row); },
  }));
  rig.assertSteerObserved();
  const options = { [L2_DEADLINE_A_HELD]: null, [L2_DEADLINE_B_ORIGIN]: null };
  const realRunAttempt = rig.launcher._runAttempt.bind(rig.launcher);
  rig.launcher._runAttempt = async (attemptOptions) => {
    // Record the ACTUAL internal options the source passes (its private signal and
    // cleanupAbortContext included), then delegate -- the receipt is always the
    // source's own.
    if (options[attemptOptions.fileSpec.file] === null) options[attemptOptions.fileSpec.file] = attemptOptions;
    return realRunAttempt(attemptOptions);
  };
  const realSetTimeout = global.setTimeout;
  const seam = { aHeldDeadline: null, captures: 0 };
  global.setTimeout = function l2TransparentTimer(fn, ms, ...rest) {
    if (ms === L2_DEADLINE_A_HELD_MS && typeof fn === 'function') {
      seam.aHeldDeadline = fn;
      seam.captures += 1;
    }
    // Transparent: the REAL timer is created and returned unchanged, so every
    // waitFor, source timer and fixture timer keeps its ordinary behaviour.
    return realSetTimeout(fn, ms, ...rest);
  };
  const result = { rig, outcome: null, rawARow: null, deadlineFiredWhileLive: null, abortWitnessedWhileLive: null };
  try {
    const job = l2RunSuite(rig, {
      // Open the rig's existing release gate, so both modelled loans are admitted.
      awaitRelease: false,
      suite: {
        // Per-file deadlines, both above the 60 s tier floor and unique per file.
        processTimeoutMs: (relFile) => (relFile.includes('a-held') ? L2_DEADLINE_A_HELD_MS : L2_DEADLINE_B_ORIGIN_MS),
      },
    });
    await S.l2SuiteWaitFor(() => rig.controls.size === 2
      && options[L2_DEADLINE_A_HELD] !== null && options[L2_DEADLINE_B_ORIGIN] !== null
      && seam.aHeldDeadline !== null, {
      intervalMs: 10, label: 'l2 deadline order: both held loans plus the source deadline',
    });
    const aControl = rig.controls.get('a-held');
    const bControl = rig.controls.get('b-origin');
    const aHeldLive = () => aControl.child.exitCode === null && aControl.child.signalCode === null;
    assert.equal(options[L2_DEADLINE_A_HELD].fileSpec.file, L2_DEADLINE_A_HELD);
    assert.equal(seam.captures >= 1, true,
      'the source registered a-held\'s own process deadline through the transparent seam');
    assert.equal(seam.aHeldDeadline !== null, true, 'the source\'s own deadline callback is captured, never invented');
    assert.equal(aHeldLive(), true, 'the a-held modelled child is live before either event');
    assert.equal(bControl.closed, false, 'the b-origin modelled child is live before either event');
    const observeAbort = () => S.l2SuiteWaitFor(() => options[L2_DEADLINE_A_HELD].signal.aborted === true
      && options[L2_DEADLINE_A_HELD].signal.reason === options[L2_DEADLINE_A_HELD].cleanupAbortContext.reason, {
      intervalMs: 10, label: 'l2 deadline order: the suite\'s own abort reached a-held',
    });
    const observeRefusal = () => S.l2SuiteWaitFor(() => rig.ops.includes(`release:${L2_DEADLINE_B_ORIGIN}`), {
      intervalMs: 10, label: 'l2 deadline order: the b-origin release refusal',
    });
    if (deadlineFirst) {
      // 1. a-held's OWN source deadline fires FIRST, while its modelled child is still
      //    live and nothing else has happened yet.
      seam.aHeldDeadline();
      result.deadlineFiredWhileLive = aHeldLive();
      // 2. ONLY THEN does b-origin close, its own release refuse, and this suite's own
      //    cleanup abort reach a-held -- which is still live.
      bControl.close();
      await observeRefusal();
      await observeAbort();
      result.abortWitnessedWhileLive = aHeldLive();
      // 3. a-held closes with its ORDINARY modelled TAP PASS, so ONLY the prior
      //    deadline can decide failure.
      aControl.close();
      result.outcome = await job;
    } else {
      // 1. b-origin closes FIRST, its own release refuses, and this suite's own
      //    cleanup abort is positively witnessed at a-held while it is still live.
      bControl.close();
      await observeRefusal();
      await observeAbort();
      result.abortWitnessedWhileLive = aHeldLive();
      // 2. ONLY NOW does a-held's own deadline fire, still live.
      seam.aHeldDeadline();
      result.deadlineFiredWhileLive = aHeldLive();
      aControl.close();
      result.outcome = await job;
    }
  } finally {
    // Restore the REAL global timer before any fixture teardown runs. The suite join
    // is never skipped: `l2SuiteFixture`'s own teardown still opens every control and
    // positively joins the suite, every modelled child and every claim.
    global.setTimeout = realSetTimeout;
  }
  result.rawARow = completedRows.find((row) => row.file === L2_DEADLINE_A_HELD) || null;
  return result;
}
exports.l2PrimarySetupRig = l2PrimarySetupRig;
exports.l2RunPrimarySetupCase = l2RunPrimarySetupCase;
exports.l2RunPrimaryRig = l2RunPrimaryRig;
exports.l2SuiteLabelOf = l2SuiteLabelOf;
exports.l2SuiteAdmissionAbortError = l2SuiteAdmissionAbortError;
exports.l2SuiteTap = l2SuiteTap;
exports.l2SuiteWorld = l2SuiteWorld;
exports.l2SuiteRegistryDouble = l2SuiteRegistryDouble;
exports.l2SuiteRig = l2SuiteRig;
exports.l2SuiteTeardown = l2SuiteTeardown;
exports.l2SuiteFixture = l2SuiteFixture;
exports.l2RunSuite = l2RunSuite;
exports.l2CountOp = l2CountOp;
exports.l2AssertBoundaryOrder = l2AssertBoundaryOrder;
exports.l2AssertCleanupOnlyReturn = l2AssertCleanupOnlyReturn;
exports.l2FanInFixture = l2FanInFixture;
exports.l2AssertIndependentCacheAuthority = l2AssertIndependentCacheAuthority;
exports.l2RunDeadlineOrderCase = l2RunDeadlineOrderCase;
