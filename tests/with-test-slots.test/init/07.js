'use strict';
const S = require('../state');
const assertLogical = require('../parts/01-assert-logical');
const ownerRead = require('../parts/02-owner-read');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const CODE_LOGICAL_EXHAUSTED = 'TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED';
const F_ADMIT_TIMEOUT_CODE = 'TEST_RESOURCE_ADMISSION_TIMEOUT';
const F_ADMIT_TIMEOUT_MESSAGE = 'nested slot reservation is exhausted';
const F_ADMIT_MAX_SLOT_ROWS = 32;
const F_ADMIT_MAX_OWNER_BYTES = 4096;
const F_ADMIT_SECRET_TEXT = 'SYNTHETIC-OWNER-SECRET';



S.test('F-ADMIT-1: an unreadable diagnostic clock is unavailable, never invented zero evidence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const originalNow = Date.now;
  let calls = 0;
  try {
    const world = await ownerRead.runAdmissionTimeoutWorld(t, {
      onStarted() {
        Date.now = () => {
          calls += 1;
          if (calls === 1) return originalNow() + 75; // fake-clock: select the existing caller deadline
          throw new Error('SYNTHETIC_DIAGNOSTIC_CLOCK_UNAVAILABLE');
        };
      },
    });
    ownerRead.assertCleanWorldTeardown(world.teardown);
    assert.ok(calls >= 2, 'the clock fault was reached after the timeout was selected');
    assert.equal(world.settled.error.code, F_ADMIT_TIMEOUT_CODE, 'diagnosis cannot replace the timeout');
    assert.equal(world.settled.error.message, F_ADMIT_TIMEOUT_MESSAGE);
    assert.equal(world.settled.error.logicalAdmissionDetails, null, 'unknown facts are explicitly unavailable');
    assert.equal(S.formatAdmissionFailure('with-test-slots', world.settled.error), `${S.F_ADMIT_LINE_PREFIX}unavailable`);
  } finally {
    Date.now = originalNow;
  }
});

// The contract states, plus the two cases that must NOT be confused with each other: a present
// directory whose owner.json is missing is unreadable (never an absent marker), and a symlinked
// marker is nonregular and never followed. The marker DIRECTORY decides the state.
S.F_ADMIT_MARKER_ROW = { slot: 0, state: 'present', pid: 200, ppid: 100, version: 2 };
S.F_ADMIT_OWNER_RECORD = (extra = {}) => JSON.stringify({
  pid: 200, ppid: 100, delegationNonce: 'a'.repeat(32), since: new Date().toISOString(), delegationVersion: S.VERSION, ...extra,
});


S.F_ADMIT_SLOT_SCENARIOS = [
  {
    name: 'an occupied marker as a present row carrying numbers only',
    state: 'present', owner: { pid: 200, ppid: 100, version: 2 }, reads: true,
  },
  {
    name: 'a missing marker directory as absent',
    state: 'absent', reads: false,
    tamper: ({ markerDirs }) => { fs.rmSync(markerDirs[1], { recursive: true, force: true }); },
  },
  {
    name: 'a present directory with no owner.json as unreadable, never absent',
    state: 'unreadable', reads: false,
    tamper: ({ markerDirs }) => {
      // The marker directory stays, with its record gone and only private .claim-* staging
      // residue left behind (the code's own documented residue), so nothing can claim it.
      fs.rmSync(path.join(markerDirs[1], 'owner.json'));
      fs.mkdirSync(path.join(markerDirs[1], '.claim-abandoned'));
    },
  },
  {
    name: 'a symlinked marker as nonregular, never followed',
    state: 'nonregular', reads: false,
    tamper: ({ markerDirs, tmpRoot }) => {
      const decoy = path.join(tmpRoot, 'decoy-marker');
      fs.mkdirSync(decoy, { recursive: true });
      fs.writeFileSync(path.join(decoy, 'owner.json'), S.F_ADMIT_OWNER_RECORD({ pid: 9999, ppid: 9999 }));
      fs.rmSync(markerDirs[1], { recursive: true, force: true });
      fs.symlinkSync(decoy, markerDirs[1]);
    },
  },
  {
    name: 'an unobservable marker directory as unknown',
    state: 'unknown', reads: false,
    faults: ({ markerDirs }) => ({ lstatPath: markerDirs[1], lstatCode: 'EACCES' }),
  },
  // --- the bounded owner-record read contract (open O_NOFOLLOW / fstat <= 4096 / read / close) ---
  {
    name: 'a valid raw record with unallowlisted secret fields as numbers only',
    state: 'present', owner: { pid: 4242, ppid: 7, version: 2 }, reads: true,
    tamper: ({ ownerFiles }) => {
      fs.writeFileSync(ownerFiles[1], S.F_ADMIT_OWNER_RECORD({
        pid: 4242, ppid: 7, secretToken: F_ADMIT_SECRET_TEXT, argv: [`--${F_ADMIT_SECRET_TEXT}`], padding: 'p'.repeat(512),
      }));
    },
  },
  {
    name: 'a symlinked owner.json as unreadable, never followed',
    state: 'unreadable', reads: false,
    tamper: ({ ownerFiles, tmpRoot }) => {
      const decoy = path.join(tmpRoot, 'decoy-record.json');
      fs.writeFileSync(decoy, S.F_ADMIT_OWNER_RECORD({ pid: 9999, ppid: 9999 }));
      fs.rmSync(ownerFiles[1]);
      fs.symlinkSync(decoy, ownerFiles[1]);
    },
  },
  {
    name: 'a nonregular owner.json as unreadable, never read',
    state: 'unreadable', reads: false,
    tamper: ({ ownerFiles }) => {
      fs.rmSync(ownerFiles[1]);
      fs.mkdirSync(ownerFiles[1]);
    },
  },
  {
    name: 'an oversized owner.json as unreadable, never read',
    state: 'unreadable', reads: false,
    tamper: ({ ownerFiles }) => {
      const oversized = S.F_ADMIT_OWNER_RECORD({ pid: 4242, ppid: 7, secretToken: F_ADMIT_SECRET_TEXT, padding: 'p'.repeat(F_ADMIT_MAX_OWNER_BYTES) });
      assert.ok(oversized.length > F_ADMIT_MAX_OWNER_BYTES, 'control: the fixture record really exceeds the byte cap');
      fs.writeFileSync(ownerFiles[1], oversized);
    },
  },
  {
    name: 'a malformed owner.json as unreadable',
    state: 'unreadable', reads: true,
    tamper: ({ ownerFiles }) => { fs.writeFileSync(ownerFiles[1], '{"pid":4242,'); },
  },
  {
    name: 'a failed owner.json open as unreadable, with no descriptor to close',
    state: 'unreadable', reads: false,
    faults: () => ({ openCode: 'EACCES' }),
  },
  {
    name: 'a failed owner.json read as unreadable, with the descriptor still closed once',
    state: 'unreadable', reads: true,
    faults: () => ({ readCode: 'EIO' }),
  },
  {
    name: 'an unverified owner.json close as unreadable, never positive metadata',
    state: 'unreadable', reads: true,
    faults: () => ({ closeCode: 'EIO' }),
  },
  {
    name: 'a truncated owner.json (short prefix, then EOF) as unreadable, never a fabricated record',
    state: 'unreadable', reads: true,
    faults: () => ({ truncatedRead: true }),
  },
];

for (const scenario of S.F_ADMIT_SLOT_SCENARIOS) {
  S.test(`F-ADMIT-1: the timeout observation reports ${scenario.name}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const probe = assertLogical.ownerReadProbeFs();
    const world = await ownerRead.runAdmissionTimeoutWorld(t, {
      slots: [0, 1], request: { max: 1, memoryBytes: 1024 },
      probe,
      fsFor: ({ markerDirs, ownerFiles }) => probe.armFaults({
        ownerFile: ownerFiles[1], ...(scenario.faults ? scenario.faults({ markerDirs, ownerFiles }) : {}),
      }),
      tamper: scenario.tamper || null,
    });
    ownerRead.assertCleanWorldTeardown(world.teardown);
    const terminal = world.settled.error;
    assert.equal(world.settled.ok, false, 'the caller deadline is what settled this wait');
    assert.equal(terminal.code, F_ADMIT_TIMEOUT_CODE);
    assert.equal(terminal.message, F_ADMIT_TIMEOUT_MESSAGE);
    const diagnostic = terminal.logicalAdmissionDetails;
    assertLogical.assertLogicalAdmissionDiagnostic(diagnostic, { requestedCpu: 1, requestedMemoryBytes: 1024, slotCount: 2 });
    assert.deepEqual(diagnostic.slots[0], S.F_ADMIT_MARKER_ROW, 'the unrelated occupied slot is reported unchanged');
    const row = diagnostic.slots.find((entry) => entry.slot === 1);
    assert.ok(row, 'the second effective-authority slot is reported');
    assert.equal(row.state, scenario.state);
    if (scenario.owner) assert.deepEqual(row, { slot: 1, state: scenario.state, ...scenario.owner });
    ownerRead.assertBoundedOwnerRead(ownerRead.ownerReadTrace(probe, world.ownerFiles[1]), { reads: scenario.reads });
    const serialized = JSON.stringify(diagnostic);
    assert.equal(serialized.includes(world.tmpRoot), false, 'no path is retained');
    assert.equal(serialized.includes(F_ADMIT_SECRET_TEXT), false, 'no raw record field reaches the diagnostic');
    assert.equal(world.after.blockerStampUnchanged, true, 'the observation mutates nothing it observes');
  });
}

S.test('F-ADMIT-1: the diagnostic reads PRIVATE authority, not the mutable public compatibility views', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const world = await ownerRead.runAdmissionTimeoutWorld(t, {
    onStarted: ({ descriptor, waiter }) => {
      // Every public compatibility view is writable, and deliberately falsified here: the retained
      // numbers must come from the owner's private authority snapshot instead.
      waiter.capacity = 99;
      waiter.memoryBytes = 1 << 20;
      waiter.available.length = 0;
      waiter.descriptor.reservationCoverage.memoryBytes = 1 << 20;
      waiter.descriptor.root.slots[0].memoryBytes = 1 << 20;
      descriptor.reservationCoverage.cpuSlots = 99;
    },
  });
  ownerRead.assertCleanWorldTeardown(world.teardown);
  const terminal = world.settled.error;
  assert.equal(terminal.code, F_ADMIT_TIMEOUT_CODE);
  assert.equal(terminal.message, F_ADMIT_TIMEOUT_MESSAGE);
  const diagnostic = terminal.logicalAdmissionDetails;
  assertLogical.assertLogicalAdmissionDiagnostic(diagnostic, { requestedCpu: 1, requestedMemoryBytes: 0, slotCount: 1 });
  assert.equal(diagnostic.ancestorCpu, 1, 'ancestor CPU comes from the private authority snapshot');
  assert.equal(diagnostic.ancestorMemoryBytes, 512, 'and so does the ancestor memory reservation');
  assert.equal(diagnostic.lastCode, CODE_LOGICAL_EXHAUSTED, 'the wait is still genuine exhaustion');
  assert.deepEqual(diagnostic.slots, [{ slot: 0, state: 'present', pid: 200, ppid: 100, version: 2 }],
    'the observation still reads the real marker, not the falsified public view');
  assert.equal(world.after.blockerStampUnchanged, true, 'and the real marker is untouched');
});

S.test('F-ADMIT-1: a granted borrow or lease carries no terminal diagnostic', async () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100]]);
  const kill = () => {};
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0, 1]);
    const owner = assertLogical.trackedOwner({ descriptor, owner: { pid: 200, ppid: 100 }, sink: owners, kill, parentOf });
    const lease = await owner.acquire({ resource: { cpuSlots: 1 } });
    const grant = owner.borrowUpTo({ max: 1 });
    assert.equal(grant.granted, 1, 'control: the opportunistic borrow really succeeded');
    for (const [what, value] of [['the async lease', lease], ['the raw grant', grant]]) {
      assert.equal(Object.prototype.hasOwnProperty.call(value, 'logicalAdmissionDetails'), false,
        `${what} gains no timeout diagnostic`);
    }
    assert.deepEqual(owner.snapshotRecovery(), { ok: true, pending: [], guardPending: false }, 'and recovery stays clean');
  } finally {
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('F-ADMIT-1: a cancelled wait keeps AbortError and gains no timeout diagnostic', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const controller = new AbortController();
  const constantStampNow = Date.now();
  const injectedNow = () => constantStampNow;
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100], [300, 100]]);
  const kill = () => {};
  let pending = null;
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    assertLogical.rawBorrow(descriptor, { owner: { pid: 200, ppid: 100 }, sink: owners, max: 1, kill, parentOf, now: injectedNow });
    const waiter = assertLogical.trackedOwner({ descriptor, owner: { pid: 300, ppid: 100 }, sink: owners, kill, parentOf, now: injectedNow });
    pending = S.acquireExactReservation(descriptor, {
      max: 1, owner: { pid: 300, ppid: 100 }, recoveryOwner: waiter, kill, parentOf, now: injectedNow,
      admissionTimeoutMs: 75, pollMs: 25, signal: controller.signal,
    });
    controller.abort();
    const error = await pending.then(() => null, (thrown) => thrown);
    assert.ok(error instanceof Error, 'the wait is settled by the cancellation, not by the deadline');
    assert.equal(error.name, 'AbortError', 'the cancellation keeps its own identity');
    assert.equal(Object.prototype.hasOwnProperty.call(error, 'logicalAdmissionDetails'), false,
      'a cancelled wait carries no timeout diagnostic');
  } finally {
    controller.abort();
    if (pending) await pending.catch(() => { /* private-world cleanup only */ });
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('F-ADMIT-1: a non-retry refusal keeps its own error and gains no timeout diagnostic', async () => {
  const tmpRoot = fs.realpathSync(assertLogical.makeTmpDir());
  const owners = [];
  const parentOf = assertLogical.fakeAncestorMap([[100, 1], [200, 100]]);
  const kill = () => {};
  try {
    const descriptor = assertLogical.nestedDescriptor(tmpRoot, [0]);
    const owner = assertLogical.trackedOwner({ descriptor, owner: { pid: 200, ppid: 100 }, sink: owners, kill, parentOf });
    const error = await owner.acquire({ resource: { cpuSlots: 3 } }).then(() => null, (thrown) => thrown);
    assert.ok(error instanceof Error, 'an over-capacity request still refuses');
    assert.match(error.message, /ancestor capacity/, 'with its existing message');
    assert.equal(error.code, undefined, 'and is never re-coded as an admission timeout');
    assert.equal(Object.prototype.hasOwnProperty.call(error, 'logicalAdmissionDetails'), false,
      'a non-retry refusal carries no timeout diagnostic');
  } finally {
    assertLogical.closeTrackedOwners(owners);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

S.test('F-ADMIT-1: the observation caps at 32 slot rows and reports the omitted count', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const slots = Array.from({ length: 33 }, (_, index) => index);
  const world = await ownerRead.runAdmissionTimeoutWorld(t, { slots });
  ownerRead.assertCleanWorldTeardown(world.teardown);
  const terminal = world.settled.error;
  assert.equal(terminal.code, F_ADMIT_TIMEOUT_CODE);
  const diagnostic = terminal.logicalAdmissionDetails;
  assertLogical.assertLogicalAdmissionDiagnostic(diagnostic, { requestedCpu: 1, requestedMemoryBytes: 0, slotCount: slots.length });
  assert.equal(diagnostic.slots.length, F_ADMIT_MAX_SLOT_ROWS, 'at most 32 rows are retained');
  assert.equal(diagnostic.omittedSlots, 1, 'the count of unretained slots is explicit, never silent');
  assert.deepEqual(diagnostic.slots.map((row) => row.slot), slots.slice(0, F_ADMIT_MAX_SLOT_ROWS),
    'the retained rows are the effective authority order, unchanged');
  assert.ok(diagnostic.slots.every((row) => row.state === 'present'), 'the blocker holds every effective-authority slot');
});

S.test('logical release contains real signal registration and removal faults without orphan polling', async (t) => {
  const getWaiter = require('../../../tools/test-slot-delegation.js').getLogicalReleaseWaiter;
  assert.equal(typeof getWaiter, 'function');
  for (const mode of ['addEventListener', 'removeEventListener', 'reentrant registration', 'reentrant registration then throw']) {
    await t.test(mode, async (caseT) => {
      caseT.mock.timers.enable({ apis: ['setTimeout'] });
      let now = 10;
      caseT.mock.method(S.performance, 'now', () => now);
      const world = assertLogical.makeLogicalReleaseDiagnosticWorld(caseT);
      world.behavior.notEntered = 1;
      const controller = new AbortController();
      const method = mode === 'removeEventListener' ? mode : 'addEventListener';
      const brokenMethod = caseT.mock.method(controller.signal, method, function (type, listener, options) {
        if (!mode.startsWith('reentrant')) throw null;
        listener();
        EventTarget.prototype.addEventListener.call(this, type, listener, options);
        if (mode.endsWith('then throw')) throw null;
      });
      let timerCallbacks = 0;
      const originalSetTimeout = globalThis.setTimeout;
      caseT.mock.method(globalThis, 'setTimeout', function (callback, delay, ...args) {
        return originalSetTimeout.call(this, (...values) => { timerCallbacks += 1; callback(...values); }, delay, ...args);
      });
      const pending = getWaiter(world.grant)({ deadlineMs: 500, signal: controller.signal });
      try {
        await new Promise((resolve) => setImmediate(resolve));
        now = 35;
        assert.doesNotThrow(() => caseT.mock.timers.tick(25), 'signal cleanup failure stays inside its owned operation');
        assert.equal(await pending, false, 'signal method failure settles the proof rather than hanging');
        assert.equal(require('node:events').getEventListeners(controller.signal, 'abort').length, 0,
          'a settled proof retains no abort listener even when its overridden removal method fails');
        assert.equal(timerCallbacks, method === 'addEventListener' ? 0 : 1,
          'a failed registration clears its timer; a fired timer is never rearmed after failure');
        brokenMethod.mock.restore();
        world.heal();
        assert.equal(world.grant.release(), true);
        assert.equal(world.sibling.release(), true);
      } finally {
        brokenMethod.mock.restore();
        controller.abort();
        await pending;
      }
    });
  }
});
// Root-tier quarantine streaks: the landing gate exports ROOT_TEST_QUARANTINE_STREAKS_DIR so root
// passes accumulate in the persistent <landing>/quarantine-streaks/root/ store. The wrapper used to
// pass a scratch streaksPath unconditionally, which outranks that env in the adapter, so every root
// streak stayed 0 and no root ledger row could auto-release. Without the env the scratch path stays.
S.test('runExplicitRootTests leaves streaksPath to the persistent store only when the gate names one', async (t) => {
  const os = require('node:os');
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wts-streaks-')));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const files = [path.join(tmpRoot, 'one.test.js')];
  fs.writeFileSync(files[0], '');
  const opts = { max: null, phase: null, exclusive: null, slotDir: path.join(tmpRoot, 'slots'), noCache: true, plan: null, gateInvocation: null, command: [] };
  const env = { ...process.env };
  delete env.ROOT_TEST_QUARANTINE_STREAKS_DIR;
  delete env.ROOT_TEST_QUARANTINE_STREAKS_PATH;
  const seen = {};
  const run = (label, runEnv) => S.runExplicitRootTests({
    opts, files, phase: 'root-tests', cwd: tmpRoot, env: runEnv,
    runTests: async (options) => { seen[label] = options; return { exitCode: 0 }; },
  });
  assert.equal(await run('scratch', env), 0);
  assert.equal(path.basename(seen.scratch.streaksPath), 'quarantine-streaks.json', 'no persistent store named: scratch beside result.json');
  assert.equal(path.dirname(seen.scratch.streaksPath), path.dirname(seen.scratch.resultPath));
  const dir = path.join(tmpRoot, 'landing-streaks');
  assert.equal(await run('dir', { ...env, ROOT_TEST_QUARANTINE_STREAKS_DIR: dir }), 0);
  assert.equal(Object.hasOwn(seen.dir, 'streaksPath'), false, 'the gate DIR env reaches the adapter un-overridden');
  assert.equal(seen.dir.baseEnv.ROOT_TEST_QUARANTINE_STREAKS_DIR, dir);
  assert.equal(await run('path', { ...env, ROOT_TEST_QUARANTINE_STREAKS_PATH: path.join(dir, 'x.json') }), 0);
  assert.equal(Object.hasOwn(seen.path, 'streaksPath'), false);
});
