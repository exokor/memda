'use strict';

// @test-inputs: ../lib/self-restart-watchdog.js ../lib/self-restart-policy.js ../lib/self-restart-judging.js ../lib/hub-link-latch.js ../lib/fd-evidence.js

// The self-restart WATCHDOG runtime. Tier: unit, hermetic — injected probes, an owned clock and a stub timer; nothing binds a port, spawns a process, sleeps or writes inside the tree, and the only writes go to an `os.tmpdir()` scratch dir removed in after().
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSelfRestartWatchdog } = require('../lib/self-restart-watchdog');
const { createJudgingRuntime, isLocalUnhealthyCause } = require('../lib/self-restart-judging');
const policy = require('../lib/self-restart-policy');
const { DEFAULTS } = require('../lib/self-restart-policy');
const hubLinkLatch = require('../lib/hub-link-latch');
const hubBridgeBox = require('../lib/hub-bridge-box');

const T0 = 1_800_000_000_000;
const STEP_MS = 30_000;
const UNHEALTHY_STREAK = DEFAULTS.UNHEALTHY_STREAK;

const scratchDirs = [];

function makeScratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-self-restart-'));
  scratchDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of scratchDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: a scratch dir that is already gone is not a test failure */
    }
  }
});

beforeEach(() => {
  hubLinkLatch._resetForTests();
});

/** The clock the test owns; `deps.now` reads it and nothing else ever advances it. */
function makeClock(start = T0) {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => { now += ms; return now; },
  };
}

/** Every seam the watchdog needs, with a decisive main probe and no hub peer by default. */
function makeWatchdog(overrides = {}) {
  const clock = makeClock();
  const restarts = [];
  const logs = [];
  const wd = createSelfRestartWatchdog({
    now: () => clock.now(),
    dataDir: makeScratch(),
    flags: { enabled: true, restartEnabled: true },
    supervisor: () => 'dev-loop',
    probeFd: async () => ({ ok: true, code: null }),
    probeMain: async () => ({ ok: false, failure: 'local_errno', code: 'EMFILE' }),
    probeLan: async () => [],
    outboundRows: () => [],
    isShuttingDown: () => false,
    bootAt: T0 - 10_000_000,
    guardSnapshot: () => ({ blockingCount: 0, blockers: [] }),
    restartCtmInProcess: (o) => {
      restarts.push(o);
      return { accepted: true, restartId: `r-${restarts.length}`, guard: {} };
    },
    log: (event, meta) => logs.push({ event, meta }),
    setInterval: () => 1,
    clearInterval: () => {},
    ...overrides,
  });
  return { wd, clock, restarts, logs };
}

/** Drive `count` ticks, one every STEP_MS, returning the snapshot after the last one. */
async function runTicks(wd, clock, count) {
  for (let i = 0; i < count; i += 1) {
    if (i > 0) clock.advance(STEP_MS);
    await wd._tickForTest();
  }
  return wd.snapshot();
}

// =============================================================================================
// The runtime, with no peer client at all
// =============================================================================================

test('the runtime answers ask_peer with no_peer and ask_lease with local_fallback, in ONE tick', async () => {
  const { wd, clock, restarts } = makeWatchdog();
  const snap = await runTicks(wd, clock, UNHEALTHY_STREAK);

  assert.equal(snap.peer && snap.peer.verdict, 'no_peer', 'no peer dep means no_peer, not a hang');
  assert.equal(snap.lease && snap.lease.verdict, 'local_fallback', 'no hub means the local budget decides');
  assert.equal(restarts.length, 1, 'exactly ONE restart for one verdict');
  assert.equal(snap.lastTick.action, 'restart', 'the tick ran capture -> ask_peer -> ask_lease -> restart');
  assert.equal(snap.state, 'watching', 'the streak is cleared by the restart');
});

test('the restart goes through restartCtmInProcess with method self-watchdog', async () => {
  const { wd, clock, restarts } = makeWatchdog();
  await runTicks(wd, clock, UNHEALTHY_STREAK);

  const call = restarts[0];
  assert.equal(call.method, 'self-watchdog');
  assert.equal(call.reason, 'self-restart:fd_exhausted');
  assert.equal(call.force, false, 'the guard had no blockers');
  assert.equal(call.openTurnHoldWaived, false);
  assert.equal(call.requester.source, 'self-watchdog');
  assert.equal(call.requester.pid, process.pid);
  assert.equal(call.request.verdict.cause, 'fd_exhausted');
  assert.ok(call.request.evidenceId, 'the evidence id rides the ledger row');
});

test('five ticks restart nothing; the sixth does', async () => {
  const { wd, clock, restarts } = makeWatchdog();
  await runTicks(wd, clock, UNHEALTHY_STREAK - 1);
  assert.equal(restarts.length, 0, 'no verdict yet');
  const snap = wd.snapshot();
  assert.equal(snap.state, 'suspect');
  assert.equal(snap.streak.count, UNHEALTHY_STREAK - 1);

  clock.advance(STEP_MS);
  await wd._tickForTest();
  assert.equal(restarts.length, 1);
});

test('a REFUSED restart is reported and leaves the loop running', async () => {
  const { wd, clock, logs } = makeWatchdog({
    restartCtmInProcess: () => ({ accepted: false, restartId: 'r-1', status: 409, body: { error: 'blocked' } }),
  });
  await runTicks(wd, clock, UNHEALTHY_STREAK);
  const row = logs.find((l) => l.event === 'self-restart.restart');
  assert.ok(row, 'the refusal was reported');
  assert.equal(row.meta.accepted, false);
  assert.equal(row.meta.restartId, 'r-1');
  const snap = wd.snapshot();
  assert.equal(snap.ticks, UNHEALTHY_STREAK, 'the watchdog kept ticking');
});

test('the evidence is captured once, into the data dir, and the journal receipt is kept', async () => {
  const { wd, clock } = makeWatchdog();
  const snap = await runTicks(wd, clock, UNHEALTHY_STREAK);
  assert.ok(snap.lastEvidence, 'an evidence record exists');
  assert.ok(/^evidence-/.test(snap.lastEvidence.evidenceId));
  assert.equal(snap.lastEvidence.cause, 'fd_exhausted');
  assert.ok(fs.existsSync(snap.lastEvidence.path), 'the evidence file was written');
  assert.equal(snap.recentReceipts.length >= 1, true);
});

// =============================================================================================
// The switches that turn a restart into detect_only
// =============================================================================================

test('no supervisor means detect_only — an exit nobody would undo is never taken', async () => {
  const { wd, clock, restarts } = makeWatchdog({ supervisor: () => null });
  await runTicks(wd, clock, UNHEALTHY_STREAK);
  assert.equal(restarts.length, 0);
  assert.equal(wd.snapshot().lastTick.action, 'detect_only');
});

test('restartEnabled:false and a hold file both stop at detect_only / suppressed_by_hold', async () => {
  const off = makeWatchdog({ flags: { enabled: true, restartEnabled: false } });
  await runTicks(off.wd, off.clock, UNHEALTHY_STREAK);
  assert.equal(off.restarts.length, 0);
  assert.equal(off.wd.snapshot().lastTick.action, 'detect_only');

  const held = makeWatchdog({ holdFiles: { present: () => true } });
  await runTicks(held.wd, held.clock, UNHEALTHY_STREAK);
  assert.equal(held.restarts.length, 0);
  assert.equal(held.wd.snapshot().lastTick.action, 'suppressed_by_hold');
  assert.equal(held.wd.snapshot().holdFile, true);
});

test('guard blockers put the tick in holding, and snapshot() says so', async () => {
  const { wd, clock, restarts } = makeWatchdog({ guardSnapshot: () => ({ blockingCount: 3, blockers: [] }) });
  await runTicks(wd, clock, UNHEALTHY_STREAK);
  assert.equal(restarts.length, 0, 'nothing was cut while holding');
  const snap = wd.snapshot();
  assert.equal(snap.lastTick.action, 'hold');
  assert.equal(snap.state, 'holding');
});

// =============================================================================================
// The runtime half of the watchdog's rows (the pure half is in
// tests/self-restart-policy.test.js; the runtime half is above).
// =============================================================================================

test('an injected resume makes every tick inconclusive · no streak, no restart', async () => {
  // The probe still reports a real fault (the default main probe is EMFILE), so the ONLY thing that
  // can keep the streak at zero is the resume exclusion — it is checked before the probes.
  const { wd, clock, restarts } = makeWatchdog({ lastResumeAt: () => clock.now() - 1_000 });
  for (let i = 0; i < UNHEALTHY_STREAK + 3; i += 1) {
    if (i > 0) clock.advance(STEP_MS);
    const tick = await wd._tickForTest();
    assert.equal(tick.kind, 'inconclusive', `tick ${i + 1} is inconclusive`);
    assert.equal(tick.reason, 'resume');
  }
  const snap = wd.snapshot();
  assert.equal(restarts.length, 0, 'nothing restarts within the 120 s resume grace');
  assert.equal(snap.streak.count, 0, 'every resume tick resets the streak');
});

test('a timeout streak spanning a resume never reaches a verdict', async () => {
  let resumeAt = 0; // no resume until the test says so — `null`-like, the check skips a 0
  const { wd, clock, restarts } = makeWatchdog({
    probeFd: async () => ({ ok: true, code: null }),
    probeMain: async () => ({ ok: false, failure: 'timeout', code: 'ETIMEDOUT' }),
    probeLan: async () => [],
    lastResumeAt: () => resumeAt,
    // A timeout is masked by a BUSY loop, so this row pins the meter quiet — otherwise the
    // reading depends on how loaded the host happens to be while the test runs. The REAL meter is
    // what the integration file measures; here only the resume exclusion is under test.
    eventLoopUtilization: () => ({ utilization: 0 }),
  });
  for (let i = 0; i < 3; i += 1) {
    if (i > 0) clock.advance(STEP_MS);
    const tick = await wd._tickForTest();
    assert.equal(tick.cause, 'main_timeout', `tick ${i + 1} is a plain timeout`);
  }
  assert.equal(wd.snapshot().streak.count, 3, 'three no-resume timeout ticks accumulated');

  // A resume 1 s before the 4th tick: the tick is inconclusive and clears the streak, so the span
  // never accumulates and no verdict opens.
  clock.advance(STEP_MS);
  resumeAt = clock.now() - 1_000;
  const resumed = await wd._tickForTest();
  assert.equal(resumed.kind, 'inconclusive');
  assert.equal(resumed.reason, 'resume');
  assert.equal(wd.snapshot().streak.count, 0);
  assert.equal(restarts.length, 0);
});

test('non-local outbound codes with the LAN address gone never restart (production probe)', async () => {
  const rows = [
    { kind: 'reach', state: 'dialing', lastErrorCode: 'ECONNREFUSED' },
    { kind: 'reach', state: 'dialing', lastErrorCode: 'ETIMEDOUT' },
    { kind: 'reach', state: 'dialing', lastErrorCode: 'ENETUNREACH' },
  ];
  const { wd, clock, restarts } = makeWatchdog({
    probeMain: async () => ({ ok: true, failure: null, code: null, status: 200 }),
    probeLan: null,           // the PRODUCTION default probe...
    lanListeners: () => [],   // ...with the LAN address gone from the interface list
    outboundRows: () => rows,
  });
  const snap = await runTicks(wd, clock, UNHEALTHY_STREAK + 2);
  assert.equal(restarts.length, 0, 'a reachability code is not process-local death');
  assert.equal(snap.streak.count, 0, 'no streak accumulated');
  assert.equal(snap.lastTick.kind, 'healthy');
});

test('isShuttingDown makes every tick inconclusive — a stop is never undone by an exit', async () => {
  // The default probe reports EMFILE; the shutting-down exclusion still wins, so nothing acts.
  const { wd, clock, restarts } = makeWatchdog({ isShuttingDown: () => true });
  for (let i = 0; i < UNHEALTHY_STREAK + 2; i += 1) {
    if (i > 0) clock.advance(STEP_MS);
    const tick = await wd._tickForTest();
    assert.equal(tick.kind, 'inconclusive');
    assert.equal(tick.reason, 'shutting_down');
    assert.equal(tick.action, null, 'no action on a shutting-down process');
  }
  assert.equal(restarts.length, 0);
  assert.equal(wd.snapshot().streak.count, 0);
});

test('interactive refuses a lan_reset-only verdict; a box restarts the confirmed one', async () => {
  const lanReset = async () => [{ ip: '192.0.2.10', port: 3466, ok: false, failure: 'reset' }];
  const healthyMain = async () => ({ ok: true, failure: null, code: null, status: 200 });

  // Role primary (no box latch): a lan_reset-only verdict is detect_only...
  const interactive = makeWatchdog({ probeLan: lanReset, probeMain: healthyMain });
  await runTicks(interactive.wd, interactive.clock, UNHEALTHY_STREAK);
  assert.equal(interactive.wd.snapshot().roleClass, 'interactive');
  assert.equal(interactive.restarts.length, 0, 'an interactive machine never acts on a LAN-only verdict');
  assert.equal(interactive.wd.snapshot().lastTick.action, 'detect_only');

  // ...while fd_exhausted still restarts on that same interactive machine.
  const interactiveFd = makeWatchdog({ probeLan: async () => [] });
  await runTicks(interactiveFd.wd, interactiveFd.clock, UNHEALTHY_STREAK);
  assert.equal(interactiveFd.restarts.length, 1, 'the real EMFILE surfaces as fd_exhausted');

  // The box role, with lan_reset trust promoted AND a peer confirming, restarts the same verdict.
  hubLinkLatch.mark(T0);
  const dataDir = makeScratch();
  fs.mkdirSync(path.join(dataDir, 'self-restart'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'self-restart', 'state.json'), JSON.stringify({
    v: 2,
    restarts: [],
    escalated: null,
    lastBoot: { at: T0, pid: 1, previousRestartMethod: null },
    lastRoleClass: { value: 'box', at: T0 },
    trust: { lan_reset: { mode: 'restart', since: T0, reason: 'promoted' } },
  }));
  const box = makeWatchdog({
    dataDir,
    probeLan: lanReset,
    probeMain: healthyMain,
    peer: { askVantage: async () => ({ verdict: 'confirmed', hubs: [] }) },
  });
  await runTicks(box.wd, box.clock, UNHEALTHY_STREAK);
  assert.equal(box.wd.snapshot().roleClass, 'box');
  assert.equal(box.restarts.length, 1, 'a box restarts a peer-confirmed lan_reset');
  assert.equal(box.restarts[0].request.verdict.cause, 'lan_reset');
  hubLinkLatch._resetForTests();
});

// =============================================================================================
// The role class and the box latch
// =============================================================================================

test('the latch module marks once and keeps the FIRST hello', () => {
  assert.equal(hubLinkLatch.everHubLinkedAt(), 0, 'a fresh process never linked a hub');
  hubLinkLatch.mark(T0 + 500);
  hubLinkLatch.mark(T0 + 900);
  assert.equal(hubLinkLatch.everHubLinkedAt(), T0 + 500, 'everHubLinkedAt is the FIRST hello');
  assert.equal(hubLinkLatch.lastHubLinkedAt(), T0 + 900);
  hubLinkLatch._resetForTests();
  assert.equal(hubLinkLatch.everHubLinkedAt(), 0);
});

test('hub-bridge-box noteHello latches the box (the one added line)', async () => {
  const dataDir = makeScratch();
  // `_resetForTests()` NULLS the box deps (`_deps = null`), so it runs FIRST — before
  // `configure()`. With the old order (configure → reset) the injection was already gone when
  // noteHello appended, so the row used the REAL clock and the append resolved through
  // `getDataDir()` into the process's own data dir instead of this test's scratch dir.
  await hubBridgeBox._resetForTests();
  hubBridgeBox.configure({ dataDir, now: () => T0 });
  assert.equal(hubLinkLatch.everHubLinkedAt(), 0);

  const ws = { auth: null, on() {} };
  hubBridgeBox.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub One' });
  assert.ok(hubLinkLatch.everHubLinkedAt() > 0, 'a hub hello latches this process as a box');
  // Drain the fire-and-forget append BEFORE the scratch dir is torn down, then prove it landed in
  // THIS test's data dir rather than the process default.
  await hubBridgeBox._resetForTests();
  assert.deepEqual(fs.readdirSync(dataDir), ['hub-link-events.jsonl'], 'the append stayed in the test data dir');
});

test('roleClass is box while the latch holds, and interactive otherwise', async () => {
  const interactive = makeWatchdog();
  await runTicks(interactive.wd, interactive.clock, 1);
  assert.equal(interactive.wd.snapshot().roleClass, 'interactive');

  hubLinkLatch.mark(T0);
  const box = makeWatchdog();
  await runTicks(box.wd, box.clock, 1);
  assert.equal(box.wd.snapshot().roleClass, 'box');
  hubLinkLatch._resetForTests();
});

test('state.json v2 is written on the restart path and a reload keeps the restart', async () => {
  const dataDir = makeScratch();
  const first = makeWatchdog({ dataDir });
  await runTicks(first.wd, first.clock, UNHEALTHY_STREAK);
  const statePath = path.join(dataDir, 'self-restart', 'state.json');
  assert.ok(fs.existsSync(statePath), 'state.json was written atomically');
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(saved.v, 2);
  assert.equal(saved.restarts.length, 1);
  assert.equal(saved.restarts[0].cause, 'fd_exhausted');
  assert.equal(saved.restarts[0].restartId, 'r-1');
  assert.ok(saved.pendingJudgement && saved.pendingJudgement.cause === 'fd_exhausted');
  assert.ok(saved.trust && saved.trust.fd_exhausted.mode === 'restart', 'the trust map is in the file');

  // A SECOND runtime on the same dir reloads it: the budget sees the restart it counts.
  const second = makeWatchdog({ dataDir });
  await runTicks(second.wd, second.clock, 1);
  assert.equal(second.wd.snapshot().budget.used, 1, 'the reloaded budget counts the first restart');
});

// =============================================================================================
// Loop safety — the restart record must survive full EMFILE.
// =============================================================================================

/**
 * A node:fs-shaped fake with an fd BUDGET: every open takes one slot, and with none free the open
 * throws EMFILE (errno −24) — what a real process at its limit does. Contents live in an in-memory
 * store keyed by path. Only the watchdog's own restart reserve can free a slot on the restart path,
 * so this reproduces the failure: the async writeState() has no fd to take, the synchronous
 * write taken right after the release does.
 */
function makeFdBudgetFs(freeSlots) {
  const store = new Map();
  const fds = new Map();
  let nextFd = 100;
  let free = freeSlots;
  const emfile = () => Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
  const take = () => { if (free <= 0) throw emfile(); free -= 1; };
  const release = () => { free += 1; };
  return {
    store,
    freeSlots: () => free,
    fs: {
      openSync: (p) => { take(); const fd = nextFd++; fds.set(fd, p); return fd; },
      closeSync: (fd) => { fds.delete(fd); release(); },
      writeFileSync: (target, data) => store.set(typeof target === 'number' ? fds.get(target) : target, data),
      fsyncSync: () => {},
      renameSync: (src, dst) => { store.set(dst, store.get(src)); store.delete(src); },
      unlinkSync: (p) => store.delete(p),
      mkdirSync: () => {},
      promises: {
        async open(p) { take(); const fd = nextFd++; fds.set(fd, p); return { close: async () => { fds.delete(fd); release(); } }; },
        async readFile(p) {
          if (!store.has(p)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
          return store.get(p);
        },
        async writeFile(p, data) { take(); store.set(p, data); release(); },
        async rename(src, dst) { store.set(dst, store.get(src)); store.delete(src); },
        async mkdir() {},
      },
    },
  };
}

test('the restart row (budget) and pendingJudgement are ON DISK before restartCtmInProcess runs, at full EMFILE', async () => {
  const dataDir = makeScratch();
  // Exactly enough free fds for the watchdog's own 4-fd restart reserve and no more, so from the very
  // first tick every other open — the fd probe, the async writeState() — throws EMFILE.
  const fake = makeFdBudgetFs(4);
  const clock = makeClock();
  const restarts = [];
  const statePath = path.join(dataDir, 'self-restart', 'state.json');
  let seenAtRestart = null;
  const wd = createSelfRestartWatchdog({
    now: () => clock.now(),
    dataDir,
    fs: fake.fs,
    flags: { enabled: true, restartEnabled: true },
    supervisor: () => 'dev-loop',
    probeMain: async () => ({ ok: false, failure: 'local_errno', code: 'EMFILE' }),
    probeLan: async () => [],
    outboundRows: () => [],
    isShuttingDown: () => false,
    bootAt: T0 - 10_000_000,
    guardSnapshot: () => ({ blockingCount: 0, blockers: [] }),
    restartCtmInProcess: (o) => {
      restarts.push(o);
      // Read the durable record at the instant the restart is requested — the whole point.
      seenAtRestart = fake.store.has(statePath) ? JSON.parse(fake.store.get(statePath)) : null;
      return { accepted: true, restartId: 'r-1', guard: {} };
    },
    log: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
  });

  await runTicks(wd, clock, UNHEALTHY_STREAK);

  assert.equal(restarts.length, 1, 'the sixth unhealthy tick requested the restart');
  assert.ok(seenAtRestart, 'state.json held the restart record when restartCtmInProcess was called');
  assert.equal(seenAtRestart.restarts.length, 1, 'the restart row (what the budget counts) is durable first');
  assert.equal(seenAtRestart.restarts[0].cause, 'fd_exhausted');
  assert.ok(seenAtRestart.pendingJudgement, 'pendingJudgement is durable before the restart');
  assert.equal(seenAtRestart.pendingJudgement.cause, 'fd_exhausted');
  // The async path never had an fd: without the release + sync write the store would still be empty.
  assert.equal(fake.freeSlots(), 4, 'the reserve was released and re-consumed by the sync write');
});

test('a demotion/incident persist at full EMFILE lands via the reserve, which is re-armed', async () => {
  const dataDir = makeScratch();
  // Exactly the watchdog's own 4-fd restart reserve and no more: from the first tick every OTHER open
  // — the async writeState() — throws EMFILE. Same helper as the restart-row test above.
  const fake = makeFdBudgetFs(4);
  const clock = makeClock();
  const statePath = path.join(dataDir, 'self-restart', 'state.json');
  // A process whose budget is ALREADY spent (two restarts inside the window, no pending verdict)
  // so its first verdict is the escalation — which opens an incident and persists it through a plain
  // `writeState()`, NOT the restart path's synchronous write. The seed is preloaded into the fd fake's
  // store: the fix under test is the write AFTER the incident, not the read.
  fake.store.set(statePath, JSON.stringify({
    v: 2,
    restarts: [
      { at: T0 - 2000, restartId: 'r-a', cause: 'fd_exhausted', evidenceId: null },
      { at: T0 - 1000, restartId: 'r-b', cause: 'fd_exhausted', evidenceId: null },
    ],
    pendingJudgement: null,
  }));

  const wd = createSelfRestartWatchdog({
    now: () => clock.now(),
    dataDir,
    fs: fake.fs,
    flags: { enabled: true, restartEnabled: true },
    supervisor: () => 'dev-loop',
    probeFd: async () => ({ ok: false, code: 'EMFILE' }),
    probeMain: async () => ({ ok: false, failure: 'local_errno', code: 'EMFILE' }),
    probeLan: async () => [],
    outboundRows: () => [],
    isShuttingDown: () => false,
    bootAt: T0 - 10_000_000,
    guardSnapshot: () => ({ blockingCount: 0, blockers: [] }),
    restartCtmInProcess: () => ({ accepted: false, restartId: 'r-x' }),
    policy: { MIN_INTERVAL_MS: 1 },
    log: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
  });
  wd.setIncidentSink(() => {}, { machineId: 'box-a' });

  // ensureInit arms the 4-fd reserve before the first tick, so the async writeState() has no fd to take
  // — the async write has no fd, so it fails without persisting.
  await runTicks(wd, clock, 8);

  const snap = wd.snapshot();
  assert.ok(snap.incident, 'the escalation opened an incident');
  assert.equal(snap.incident.key, 'box-a:fd_exhausted');
  // The incident is ON DISK. Without the reserve fallback the async write throws EMFILE and the
  // store still holds only the preloaded seed (no incident).
  assert.ok(fake.store.has(statePath), 'state.json was written through the reserve');
  const saved = JSON.parse(fake.store.get(statePath));
  assert.ok(saved.incident && saved.incident.key === 'box-a:fd_exhausted',
    'the incident recorded BEFORE the write is on disk (the async write alone had no fd)');
  // And the reserve is re-armed: all 4 slots are held again (free 0, exactly as after arming).
  assert.equal(fake.freeSlots(), 0, 'the 4-fd reserve was released for the write and re-armed after it');
  wd.stop();
});

test('a box role written to state.json is honoured on the next boot, and expires after 24 h', async () => {
  const dataDir = makeScratch();
  fs.mkdirSync(path.join(dataDir, 'self-restart'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'self-restart', 'state.json'), JSON.stringify({
    v: 2,
    restarts: [],
    escalated: null,
    lastBoot: { at: T0, pid: 1, previousRestartMethod: null },
    lastRoleClass: { value: 'box', at: T0 },
  }));

  const fresh = makeWatchdog({ dataDir });
  await runTicks(fresh.wd, fresh.clock, 1);
  assert.equal(fresh.wd.snapshot().roleClass, 'box', 'a persisted box role survives the reload');

  const stale = makeWatchdog({ dataDir, now: () => T0 + DEFAULTS.ESCALATION_AUTO_CLEAR_MS + 1 });
  await stale.wd._tickForTest();
  assert.equal(stale.wd.snapshot().roleClass, 'interactive', 'older than 24 h it no longer decides');
});

// =============================================================================================
// The snapshot shape
// =============================================================================================

test('snapshot() carries the diagnostics fields and never exceeds 8 KiB', async () => {
  const { wd, clock } = makeWatchdog();
  const snap = await runTicks(wd, clock, 1);
  for (const key of ['enabled', 'mode', 'supervisor', 'roleClass', 'state', 'streak', 'lastTick',
    'fd', 'budget', 'escalated', 'holdFile', 'lastEvidence', 'recentReceipts', 'trust', 'peer', 'lease',
    // The open incident, the `self_restart_incident` alarm input.
    'incident']) {
    assert.ok(Object.prototype.hasOwnProperty.call(snap, key), `snapshot() has ${key}`);
  }
  assert.equal(snap.enabled, true);
  assert.equal(snap.mode, 'restart');
  assert.equal(snap.supervisor, 'dev-loop');
  assert.equal(snap.budget.max, DEFAULTS.MAX_SELF_RESTARTS);
  assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') <= 8 * 1024);
});

test('with the watch disabled the snapshot reports mode off', () => {
  const { wd } = makeWatchdog({ flags: { enabled: false, restartEnabled: true } });
  const snap = wd.snapshot();
  assert.equal(snap.enabled, false);
  assert.equal(snap.mode, 'off');
});

test('start()/stop() arm and clear exactly one timer and never throw', () => {
  let armed = 0;
  let cleared = 0;
  const { wd } = makeWatchdog({
    setInterval: () => { armed += 1; return { unref() {} }; },
    clearInterval: () => { cleared += 1; },
  });
  assert.equal(wd.start(), 1);
  assert.equal(wd.start(), 0, 'start() is idempotent');
  assert.equal(armed, 1);
  assert.equal(wd.stop(), 1);
  assert.equal(cleared, 1);
});

// =============================================================================================
// Enforcement: the runtime may not exit, kill, or reach the restart route over HTTP
// =============================================================================================

test('the watchdog and the policy contain no exit, kill, supervisor command or child process', () => {
  const root = path.join(__dirname, '..', 'lib');
  const forbidden = [
    /process\s*\.\s*exit\b/,
    /process\s*\.\s*kill\b/,
    /\blaunchctl\b/,
    /\bsystemctl\b/,
    /child_process/,
    /\bfetch\s*\(/,
    /\/api\/restart/,
  ];
  for (const file of ['self-restart-watchdog.js', 'self-restart-policy.js']) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${file} must not match ${pattern}`);
    }
  }
});

// =============================================================================================
// Both probe dials are pinned DIRECT
// =============================================================================================

test('the probes pin direct — an explicit `false` agent would dial a SECOND, PLAINTEXT socket', () => {
  // MEASURED on node v25 (and the trap lib/peer-transport.js documents): `http.request` replaces an
  // explicit-false agent with its own private agent, and that agent's `createConnection` WINS over
  // `options.createConnection` — so the LAN probe's SPKI-checked TLS socket was never used and a
  // fresh plaintext TCP connection went to the HTTPS port instead. Both dials therefore ride the
  // shared `directAgent(...)` primitive, which is also what egress-proxy-lint
  // requires of a new dial.
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'self-restart-watchdog.js'), 'utf8');
  assert.equal(/\bagent\s*:\s*false\b/.test(source), false, 'no dial may opt out with an explicit false agent');
  assert.ok(source.includes("directAgent('http:')"), 'the loopback /livez dial pins direct');
  assert.ok(/agent:\s*pinnedDirectAgent\(/.test(source), 'the LAN dial hands the agent the SPKI-checked socket');
});

// =============================================================================================
// Judging at boot, demotion, the shadow judge and the outcome stats in snapshot()
// =============================================================================================

/**
 * A fake fd-evidence primitive whose capture() writes a CONTROLLED evidence file into the data dir,
 * so the runtime's boot-time judge (which reads `<dataDir>/self-restart/<evidenceId>.json`) can be
 * driven with a stated fd.pct and errno ring.
 */
function fakeFdEvidence(evidenceId, evidenceBody) {
  return {
    openReserve() { return 16; },
    releaseReserve() { return 16; },
    isLocalErrno: () => true,
    noteError() {},
    recentErrors: () => [],
    limit: () => ({ soft: 100, hard: 100 }),
    count: () => ({ count: 10, method: 'proc', error: null }),
    breakdown: () => ({ kinds: null }),
    capture({ dataDir } = {}) {
      const dir = path.join(dataDir, 'self-restart');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${evidenceId}.json`);
      fs.writeFileSync(file, JSON.stringify({ v: 1, evidenceId, ...evidenceBody }));
      return { evidenceId, bytes: 1, path: file, error: null };
    },
  };
}

/** The healthy probe set: nothing is wrong, so a post-grace run can be all-healthy. */
const HEALTHY_PROBES = {
  probeFd: async () => ({ ok: true, code: null }),
  probeMain: async () => ({ ok: true, failure: null, code: null, status: 200 }),
  probeLan: async () => [],
};

test('a decisive verdict restarts, and the NEXT process judges it fixed after 10 healthy ticks', async () => {
  const dataDir = makeScratch();
  // The capture must show a real fault (fd.pct high / a non-empty errno ring), else the judge would
  // (correctly) call it unneeded. This is the "the fault was real and the restart fixed it" case.
  const evidence = fakeFdEvidence('evidence-fake-fixed', { fd: { pct: 0.97 }, recentErrors: [{ at: T0, code: 'EMFILE' }] });
  const first = makeWatchdog({ dataDir, fdEvidence: evidence });
  await runTicks(first.wd, first.clock, UNHEALTHY_STREAK);
  assert.equal(first.restarts.length, 1, 'the decisive cause restarted');
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'self-restart', 'state.json'), 'utf8'));
  assert.ok(saved.pendingJudgement && saved.pendingJudgement.cause === 'fd_exhausted', 'the verdict is on disk');

  // The "next process": a fresh runtime over the same data dir, probing healthy, that starts at the
  // same instant as the pending verdict (so the age rule never fires).
  const second = makeWatchdog({ dataDir, ...HEALTHY_PROBES, now: () => first.clock.now() });
  // 10 post-grace healthy ticks -> fixed. The clock is shared and NOT advanced, because the runtime
  // judges on tick COUNT, not on elapsed wall time.
  for (let i = 0; i < 10; i += 1) await second.wd._tickForTest();
  const snap = second.wd.snapshot();
  assert.equal(snap.pendingJudgement, null, 'the pending verdict was judged and cleared');
  assert.equal(snap.outcomes.byCause.fd_exhausted.fixed, 1, 'judged fixed');
  assert.equal(snap.trust.fd_exhausted.mode, 'restart', 'a fixed restart does not demote a decisive cause');
  assert.equal(snap.outcomes.falseRate, 0);
});

test('fd.pct 0.3 with an empty ring is judged unneeded, demotes fd_exhausted to shadow, alarms', async () => {
  const dataDir = makeScratch();
  const evidence = fakeFdEvidence('evidence-fake-1', { fd: { pct: 0.3 }, recentErrors: [] });
  const first = makeWatchdog({ dataDir, fdEvidence: evidence });
  await runTicks(first.wd, first.clock, UNHEALTHY_STREAK);
  assert.equal(first.restarts.length, 1, 'the decisive cause still restarted');

  const second = makeWatchdog({ dataDir, ...HEALTHY_PROBES, now: () => first.clock.now() });
  // One healthy post-grace tick is enough to read the evidence and decide `unneeded`.
  await second.wd._tickForTest();
  const snap = second.wd.snapshot();
  assert.equal(snap.pendingJudgement, null, 'judged');
  assert.equal(snap.outcomes.byCause.fd_exhausted.unneeded, 1, 'the evidence showed no fault');
  assert.equal(snap.trust.fd_exhausted.mode, 'shadow', 'an unneeded outcome demotes even a decisive cause');
  assert.ok(snap.falseAlarmUntil > first.clock.now(), 'the self_restart_false alarm is raised for 24 h');
});

test('a pending verdict older than 1 h with no ticks is judged unjudged', async () => {
  const dataDir = makeScratch();
  fs.mkdirSync(path.join(dataDir, 'self-restart'), { recursive: true });
  const verdictAt = T0 - 2 * 3600_000;
  fs.writeFileSync(path.join(dataDir, 'self-restart', 'state.json'), JSON.stringify({
    v: 2,
    restarts: [{ at: verdictAt, restartId: 'r-old', cause: 'fd_exhausted', evidenceId: null }],
    pendingJudgement: { restartId: 'r-old', cause: 'fd_exhausted', verdictAt, evidenceId: null, peer: null },
  }));
  const wd = makeWatchdog({ dataDir }).wd;
  await wd._tickForTest(); // ensureInit runs bootJudgement before the first tick
  const snap = wd.snapshot();
  assert.equal(snap.pendingJudgement, null, 'the stale verdict was closed');
  assert.equal(snap.outcomes.byCause.fd_exhausted, undefined, 'unjudged is not a restart/shadow outcome count');
  // It WAS recorded (as an outcome row) — read it back from state.json.
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'self-restart', 'state.json'), 'utf8'));
  assert.equal(saved.outcomes.length, 1);
  assert.equal(saved.outcomes[0].outcome, 'unjudged');
});

test('snapshot().outcomes carries byCause, falseRate and shadowFalseRate over a full cycle', async () => {
  const { wd, clock } = makeWatchdog();
  const snap = await runTicks(wd, clock, UNHEALTHY_STREAK);
  assert.ok(snap.outcomes && typeof snap.outcomes === 'object');
  assert.ok(Object.prototype.hasOwnProperty.call(snap.outcomes, 'byCause'));
  assert.ok(Object.prototype.hasOwnProperty.call(snap.outcomes, 'falseRate'));
  assert.ok(Object.prototype.hasOwnProperty.call(snap.outcomes, 'shadowFalseRate'));
  assert.ok(Object.prototype.hasOwnProperty.call(snap, 'falseAlarmUntil'));
  assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') <= 8 * 1024, 'still under 8 KiB');
});

test('a lan_reset shadow verdict with a confirming peer is judged shadow_true', async () => {
  hubLinkLatch.mark(T0); // box role, so a LAN-only verdict is not detect_only
  const { wd, clock } = makeWatchdog({
    probeFd: async () => ({ ok: true, code: null }),
    probeMain: async () => ({ ok: true, failure: null }),
    probeLan: async () => [{ ip: '192.0.2.10', port: 3466, ok: false, failure: 'reset' }],
    peer: { askVantage: async () => ({ verdict: 'confirmed', hubs: [] }) },
  });
  // Open the verdict (6 unhealthy ticks), then sit past SHADOW_PERSIST_MS (10 min) so it is judged.
  for (let i = 0; i < UNHEALTHY_STREAK + 21; i += 1) {
    if (i > 0) clock.advance(STEP_MS);
    await wd._tickForTest();
  }
  const snap = wd.snapshot();
  assert.equal(snap.trust.lan_reset.mode, 'shadow', 'shadow_true never promotes by itself');
  assert.equal(snap.outcomes.byCause.lan_reset.shadow_true, 1, 'the persistent fault was judged shadow_true');
  hubLinkLatch._resetForTests();
});

// =============================================================================================
// The incidents and the alarm input
// =============================================================================================

test('an escalate action opens exactly ONE incident, keyed `${machineId}:${cause}`', async () => {
  const dataDir = makeScratch();
  // Seed the budget as ALREADY spent (two restarts inside the window, no pending verdict), so the
  // very first verdict of this run is the escalation itself — nothing else can open the incident first.
  fs.mkdirSync(path.join(dataDir, 'self-restart'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'self-restart', 'state.json'), JSON.stringify({
    v: 2,
    restarts: [
      { at: T0 - 2000, restartId: 'r-a', cause: 'fd_exhausted', evidenceId: null },
      { at: T0 - 1000, restartId: 'r-b', cause: 'fd_exhausted', evidenceId: null },
    ],
    pendingJudgement: null,
  }));

  const incidents = [];
  const { wd, clock } = makeWatchdog({
    dataDir,
    restartCtmInProcess: () => ({ accepted: false, restartId: 'r-x' }),
    policy: { MIN_INTERVAL_MS: 1 },
  });
  wd.setIncidentSink((incident) => { incidents.push(incident); }, { machineId: 'box-a' });

  // UNHEALTHY_STREAK/UNHEALTHY_MIN_SPAN_MS are read from DEFAULTS by the policy (not compressible):
  // one verdict costs 6 ticks at 30 s, and the seeded budget makes that verdict escalate.
  const snap = await runTicks(wd, clock, 8);
  assert.ok(snap.escalated, 'the escalation latch is set');
  assert.ok(snap.incident, 'snapshot().incident is open');
  assert.equal(snap.incident.key, 'box-a:fd_exhausted', 'the key is `${machineId}:${cause}`');
  assert.equal(snap.incident.trigger, 'escalate:budget_exhausted');
  assert.equal(snap.incident.cause, 'fd_exhausted');
  assert.equal(snap.incident.reported, false, 'a fresh incident is unreported');
  assert.equal(incidents.length, 1, 'exactly one incident reached the sink');

  // The latch means no further verdict action at all — so no second incident, ever.
  await runTicks(wd, clock, 12);
  assert.equal(incidents.length, 1, 'a latched escalation never opens a second incident');
});

test('DIFFERENT triggers on the same key open exactly one incident; a new cause replaces it', async () => {
  // Driven at the judging runtime directly: the watchdog's own tick cannot produce two triggers on one
  // key, because the first `not_fixed` demotes the cause to shadow and the shadow path never
  // spends the budget again. The contract is the runtime's, so it is asserted there.
  const incidents = [];
  const holder = {
    set(fn, meta) { this._fn = fn; this._meta = meta; return fn; },
    meta() { return this._meta; },
    emit(record) { incidents.push(record); },
  };
  holder.set(() => {}, { machineId: 'box-a' });
  const state = policy.initialState(T0);
  const runtime = createJudgingRuntime({
    getState: () => state,
    persist: async () => {},
    journal: () => {},
    log: () => {},
    now: () => T0,
    incident: holder,
    fdPct: () => 0.1,
    supervisorPresent: () => true,
  });

  // Reads the RECENT TICK WINDOW, so the machine must have one before it can be called healthy.
  for (let i = 0; i < DEFAULTS.JUDGE_HEALTHY_TICKS; i += 1) {
    runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, T0 - 100 + i);
  }

  const first = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0 + 1);
  assert.equal(first.trigger, 'escalate:budget_exhausted');
  assert.equal(first.key, 'box-a:fd_exhausted');
  assert.equal(first.local, true, 'fd.pct 0.1 with a supervisor is healthy enough to spawn');
  assert.equal(state.incident.key, 'box-a:fd_exhausted', 'the incident is persisted in state');

  const second = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'pool_cap' }, T0 + 2);
  assert.equal(second, null, 'a second trigger on the same key while open is a no-op');
  assert.equal(incidents.length, 1, 'the sink saw exactly one incident');

  // A DIFFERENT cause is a different key: the slot moves on to the newest fault.
  const other = await runtime.noteAction({ type: 'escalate', cause: 'main_timeout', reason: 'pool_cap' }, T0 + 3);
  assert.equal(other.key, 'box-a:main_timeout');
  assert.equal(incidents.length, 2);
  assert.equal(state.incident.key, 'box-a:main_timeout');
});

test('a shadow fault still unhealthy at +60 min opens ONE incident and restarts nothing', async () => {
  hubLinkLatch.mark(T0); // box role, so a LAN-only verdict is not detect_only
  const incidents = [];
  const { wd, clock, restarts } = makeWatchdog({
    probeFd: async () => ({ ok: true, code: null }),
    probeMain: async () => ({ ok: true, failure: null }),
    probeLan: async () => [{ ip: '192.0.2.10', port: 3466, ok: false, failure: 'reset' }],
    peer: { askVantage: async () => ({ verdict: 'confirmed', hubs: [] }) },
  });
  wd.setIncidentSink((incident) => { incidents.push(incident); }, { machineId: 'box-a' });

  // The verdict opens on tick UNHEALTHY_STREAK; +SHADOW_PERSIST_MS (10 min) judges it shadow_true;
  // +SHADOW_ESCALATE_MS (60 min) is the escalation check. 30 s per tick, so 140 ticks covers it all.
  await runTicks(wd, clock, 140);
  const snap = wd.snapshot();
  assert.equal(restarts.length, 0, 'a shadow cause never restarts');
  assert.ok(snap.incident, 'the persistent shadow fault opened an incident');
  assert.equal(snap.incident.cause, 'lan_reset');
  assert.equal(snap.incident.trigger, 'shadow_escalate');
  assert.equal(incidents.length, 1, 'exactly one incident for the whole persistent fault');
  hubLinkLatch._resetForTests();
});

test('the incident record is mirrored into state.json, so a reload keeps it open', async () => {
  const dataDir = makeScratch();
  const first = makeWatchdog({
    dataDir,
    restartCtmInProcess: () => ({ accepted: false, restartId: 'r-x' }),
    policy: { MIN_INTERVAL_MS: 1, UNHEALTHY_STREAK: 2, UNHEALTHY_MIN_SPAN_MS: 1 },
  });
  first.wd.setIncidentSink(() => {}, { machineId: 'box-a' });
  await runTicks(first.wd, first.clock, 20);
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'self-restart', 'state.json'), 'utf8'));
  assert.ok(saved.incident && saved.incident.key === 'box-a:fd_exhausted', 'state.json keeps the open incident');

  const second = makeWatchdog({ dataDir, now: () => first.clock.now() });
  await second.wd._tickForTest();
  assert.ok(second.wd.snapshot().incident, 'the reloaded runtime reports the incident open');
});

test('an incident on a machine with a local errno in its last ticks is routed to the hub', async () => {
  const incidents = [];
  const { wd, clock } = makeWatchdog({
    restartCtmInProcess: () => ({ accepted: false, restartId: 'r-x' }),
    policy: { MIN_INTERVAL_MS: 1, UNHEALTHY_STREAK: 2, UNHEALTHY_MIN_SPAN_MS: 1 },
  });
  wd.setIncidentSink((incident) => { incidents.push(incident); }, { machineId: 'box-a' });
  // Every tick here fails with EMFILE, so the last 10 ticks carry a local errno: NOT healthy enough
  // to spawn its own debugger, so the incident must be handed to a hub.
  await runTicks(wd, clock, 20);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].local, false, 'a local errno in the window means the hub launches');
});

test('an incident from the armed dev fault seam is marked synthetic (the dry-run brief)', async () => {
  const incidents = [];
  const { wd, clock } = makeWatchdog({
    restartCtmInProcess: () => ({ accepted: false, restartId: 'r-x' }),
    policy: { MIN_INTERVAL_MS: 1, UNHEALTHY_STREAK: 2, UNHEALTHY_MIN_SPAN_MS: 1 },
  });
  wd.setIncidentSink((incident) => { incidents.push(incident); }, { machineId: 'box-a', synthetic: true });
  await runTicks(wd, clock, 20);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].synthetic, true, 'the fault seam marks its incidents');
});

// =============================================================================================
// The incident lifecycle (close rule, resend, main health)
// =============================================================================================

/** A sink holder shaped exactly as lib/self-restart-watchdog.js#createIncidentSinkHolder. */
function judgingHolder(emitted = []) {
  let meta = { machineId: 'box-a', synthetic: false };
  return {
    set(fn, options) { if (options) meta = { ...meta, ...options }; },
    meta: () => meta,
    emitted,
    emit(record) { emitted.push(record); },
  };
}

/** A judging runtime over one in-memory v2 state, with every seam injected. */
function judgingHarness({ reportIncident = null, journal = () => {} } = {}) {
  const state = policy.initialState(T0);
  const holder = judgingHolder();
  const runtime = createJudgingRuntime({
    getState: () => state,
    persist: async () => {},
    journal,
    log: () => {},
    now: () => T0,
    incident: holder,
    fdPct: () => 0.1,
    supervisorPresent: () => true,
    reportIncident,
  });
  return { state, holder, runtime };
}

/** Note `count` ticks of the given kind at `startAt`, one PROBE_INTERVAL_MS apart. */
function noteTicks(runtime, count, { kind = 'healthy', cause = null, reason = null } = {}, startAt = T0) {
  for (let i = 0; i < count; i += 1) {
    runtime.noteTick({ kind, cause, reason }, startAt + i * STEP_MS);
  }
}

test('recovery closes only after RECUR_WINDOW_MS with no same-cause fault', async () => {
  const closed = [];
  const { state, runtime } = judgingHarness({
    journal: (row) => { if (row.kind === 'self-restart-incident-closed') closed.push(row); },
  });
  // A healthy window exists BEFORE the incident, so the opening tick reads the machine as local.
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, {}, T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  const opened = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  assert.ok(opened && state.incident, 'the incident is open');
  assert.equal(state.incident.lastFaultAt, T0, 'the opening tick is the first fault instant');

  // A full healthy window right after opening is NOT enough: the fault must ALSO have been silent for
  // RECUR_WINDOW_MS, so a recurrence is never closed over by an older healthy run.
  for (let i = 1; i <= DEFAULTS.JUDGE_HEALTHY_TICKS; i += 1) {
    runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, T0 + i * STEP_MS);
    await runtime.incidentTick(T0 + i * STEP_MS);
  }
  assert.ok(state.incident, 'ten healthy ticks inside the window do not close a recurring fault');

  // One ms short of the window it is still open …
  const almost = T0 + DEFAULTS.RECUR_WINDOW_MS - 1;
  runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, almost);
  await runtime.incidentTick(almost);
  assert.ok(state.incident, 'one ms before the window it is still open');

  // … and at the window boundary, with the last JUDGE_HEALTHY_TICKS judged ticks healthy, it closes.
  const at = T0 + DEFAULTS.RECUR_WINDOW_MS;
  runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, at);
  const out = await runtime.incidentTick(at);
  assert.equal(out.closed && out.closed.reason, 'recovered');
  assert.equal(state.incident, null, 'the incident slot is free again');
  assert.equal(closed.length, 1);
  assert.equal(closed[0].kind, 'self-restart-incident-closed');
  assert.equal(closed[0].reason, 'recovered');
  assert.equal(closed[0].key, 'box-a:fd_exhausted');
});

test('a same-cause fault inside RECUR_WINDOW_MS keeps the incident open and blocks a second', async () => {
  const { state, holder, runtime } = judgingHarness();
  // An UNHEALTHY window, so the opening tick routes to the hub (local:false); only the slot is asserted.
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, { kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd:EMFILE' },
    T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  const opened = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  assert.ok(opened && state.incident, 'the first incident is open');
  const openedId = state.incident.id;
  const emittedAfterOpen = holder.emitted.length;

  // +2 h: the SAME cause faults again. It pushes the recovery clock out and opens nothing new.
  const t2 = T0 + 2 * 3600_000;
  runtime.noteTick({ kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd:EMFILE' }, t2);
  await runtime.incidentTick(t2);
  assert.equal(state.incident.lastFaultAt, t2, 'the recurrence advanced lastFaultAt');
  assert.equal(state.incident.id, openedId, 'still the one open incident');

  // +4 h: an escalation on the same key is a no-op — no second incident, no new emit.
  const t4 = T0 + 4 * 3600_000;
  const again = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, t4);
  assert.equal(again, null, 'a second trigger on the open key is a no-op');
  assert.equal(state.incident.lastFaultAt, t4, 'a same-key trigger also advances lastFaultAt');
  assert.equal(state.incident.id, openedId);
  assert.equal(holder.emitted.length, emittedAfterOpen, 'no second incident reached the sink');

  // And an hour of healthy ticks still does not close it — the fault was not silent for RECUR_WINDOW_MS.
  const t5 = t4 + 3600_000;
  runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, t5);
  await runtime.incidentTick(t5);
  assert.ok(state.incident, 'a recurrence keeps the incident open well past the old ten-tick rule');
});

test('fix: an incident with no recovery closes at INCIDENT_EXPIRE_MS and says "expired"', async () => {
  const closed = [];
  const { state, runtime } = judgingHarness({
    journal: (row) => { if (row.kind === 'self-restart-incident-closed') closed.push(row); },
  });
  // An UNHEALTHY window: not healthy enough to spawn locally, and no recovery streak can form.
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, { kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd:EMFILE' },
    T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  const opened = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  assert.equal(opened.local, false, 'a local errno in the window routes to the hub');

  await runtime.incidentTick(T0 + DEFAULTS.INCIDENT_EXPIRE_MS - 1);
  assert.ok(state.incident, 'one ms before the bound it is still open');

  const out = await runtime.incidentTick(T0 + DEFAULTS.INCIDENT_EXPIRE_MS);
  assert.equal(out.closed && out.closed.reason, 'expired');
  assert.equal(state.incident, null);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'expired');
});

test('a hub-routed incident is re-sent until acked, at most once per 5 min, and stops at the ack', async () => {
  const sends = [];
  const reported = [];
  const { state, runtime } = judgingHarness({
    reportIncident: async (incident) => {
      sends.push(incident.id);
      return { acked: sends.length >= 3, hubInstanceId: 'hub-1' };
    },
    journal: (row) => { if (row.kind === 'self-restart-incident-reported') reported.push(row); },
  });
  // Unhealthy window → the incident is hub-routed, and no recovery streak can close it.
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, { kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd:EMFILE' },
    T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  const opened = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  assert.equal(opened.local, false);
  assert.equal(state.incident.acked, false);
  assert.equal(state.incident.reportedAt, T0, 'the opening tick\'s own sink emit is the first hand-off');

  await runtime.incidentTick(T0 + DEFAULTS.INCIDENT_RESEND_MS - 1);
  assert.equal(sends.length, 0, 'never sooner than one resend per 5 min');

  const first = await runtime.incidentTick(T0 + DEFAULTS.INCIDENT_RESEND_MS);
  assert.equal(sends.length, 1);
  assert.equal(first.reported.acked, false, 'still unacked');
  await runtime.incidentTick(T0 + 2 * DEFAULTS.INCIDENT_RESEND_MS);
  assert.equal(sends.length, 2, 'still unacked, so it is sent again');
  const third = await runtime.incidentTick(T0 + 3 * DEFAULTS.INCIDENT_RESEND_MS);
  assert.equal(sends.length, 3, 'the third try');
  assert.equal(third.reported.acked, true, 'and it is acked on the third try');
  assert.equal(state.incident.acked, true);
  assert.equal(state.incident.reported, true, '`reported` flips with the ack');

  await runtime.incidentTick(T0 + 4 * DEFAULTS.INCIDENT_RESEND_MS);
  assert.equal(sends.length, 3, 'the sends stop after the ack');
  assert.equal(reported.length, 3, 'one journal row per send');
  assert.equal(new Set(sends).size, 1, 'the SAME incident id is re-sent every time');
});

test('a LOCAL incident is never reported to a hub, and a hub-less box has nothing to send', async () => {
  const sends = [];
  const { state, runtime } = judgingHarness({
    reportIncident: async (incident) => { sends.push(incident.id); return { acked: false }; },
  });
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, {}, T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  const opened = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  assert.equal(opened.local, true);
  assert.equal(state.incident.reportedAt, null, 'a local incident starts no resend clock');
  await runtime.incidentTick(T0 + 10 * DEFAULTS.INCIDENT_RESEND_MS);
  assert.equal(sends.length, 0, 'this machine launches its own incident; it never reports it');

  // No hub at all: the resend is a no-op, never a throw.
  const bare = judgingHarness();
  noteTicks(bare.runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, { kind: 'unhealthy', cause: 'fd_exhausted' },
    T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  await bare.runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  const noop = await bare.runtime.incidentTick(T0 + 10 * DEFAULTS.INCIDENT_RESEND_MS);
  assert.equal(noop.reported, null, 'a box with no hub has nothing to send');
});

test('a decisive-cause incident opens local:false, then is handed over LOCALLY once the box is healthy', async () => {
  // No `reportIncident`: a hub-less box, exactly the dev run that found this defect.
  const { state, holder, runtime } = judgingHarness();
  // Every tick of the opening window is an UNHEALTHY tick of the decisive cause, so the incident opens
  // with `local:false` — correct at that instant (a box at EMFILE cannot spawn).
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, { kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd:EMFILE' },
    T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  const opened = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  assert.equal(opened.local, false, 'opened unhealthy, so the hub was the route');
  assert.equal(holder.emitted.length, 1, 'the opening emit is the only hand-off so far');
  assert.equal(holder.emitted[0].local, false);

  // FEWER than JUDGE_HEALTHY_TICKS healthy ticks: not healthy enough yet, so no hand-over, no emit.
  for (let i = 1; i <= DEFAULTS.JUDGE_HEALTHY_TICKS - 1; i += 1) {
    runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, T0 + i * STEP_MS);
    const out = await runtime.incidentTick(T0 + i * STEP_MS);
    assert.equal(out.handedLocal, null, `tick ${i} (< ${DEFAULTS.JUDGE_HEALTHY_TICKS} healthy ticks) hands nothing over`);
  }
  assert.equal(state.incident.local, false, 'still hub-routed');
  assert.equal(holder.emitted.length, 1);

  // The TENTH healthy tick: localHealthy() is true (10 healthy ticks, fd.pct 0.1, supervisor present),
  // so the machine's OWN health evidence hands the incident over LOCALLY (never "launching on
  // unreachability" — requires the health evidence).
  const tenth = T0 + DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS;
  runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, tenth);
  const out = await runtime.incidentTick(tenth);
  assert.ok(out.handedLocal, 'the incident was handed over locally');
  assert.equal(out.handedLocal.key, 'box-a:fd_exhausted');
  assert.equal(state.incident.local, true, 'the persisted record flips to local');
  assert.equal(state.incident.localSince, tenth, 'the flip records when it happened');
  assert.equal(holder.emitted.length, 2, 'exactly two emits: the open and the hand-over');
  assert.equal(holder.emitted[1].local, true, 'the second emit is the local launch');
  assert.equal(holder.emitted[1].id, state.incident.id, 'the SAME incident id is re-emitted');

  // Further healthy ticks emit NOTHING more — the record is local now, so there is no second hand-over.
  runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, tenth + STEP_MS);
  const more = await runtime.incidentTick(tenth + STEP_MS);
  assert.equal(more.handedLocal, null);
  assert.equal(holder.emitted.length, 2, 'no further emit');
});

test('an ACKED incident is the hub\'s and is never handed over locally', async () => {
  const { state, holder, runtime } = judgingHarness();
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, { kind: 'unhealthy', cause: 'fd_exhausted', reason: 'fd:EMFILE' },
    T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  assert.equal(state.incident.local, false);
  state.incident.acked = true; // a hub claimed it (`acked`)

  for (let i = 1; i <= DEFAULTS.JUDGE_HEALTHY_TICKS; i += 1) {
    runtime.noteTick({ kind: 'healthy', cause: null, reason: null }, T0 + i * STEP_MS);
    const out = await runtime.incidentTick(T0 + i * STEP_MS);
    assert.equal(out.handedLocal, null, 'an acked incident is never flipped local');
  }
  assert.equal(state.incident.local, false, 'the hub keeps it');
  assert.equal(holder.emitted.length, 1, 'no local hand-over emit');
});

test('fix: any main_* unhealthy tick in the window means the machine is not healthy enough', async () => {
  const { state, runtime } = judgingHarness();
  // Nine healthy ticks and ONE main_reset: the loopback listener failed, so the box is not healthy.
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS - 1, {}, T0 - DEFAULTS.JUDGE_HEALTHY_TICKS * STEP_MS);
  runtime.noteTick({ kind: 'unhealthy', cause: 'main_reset', reason: 'main_reset' }, T0 - STEP_MS);
  assert.equal(runtime.localHealthy(), false, 'a main_* cause in the window is not healthy');

  const opened = await runtime.noteAction({ type: 'escalate', cause: 'fd_exhausted', reason: 'budget_exhausted' }, T0);
  assert.equal(opened.local, false, 'so the incident is routed to the hub, not spawned here');

  // The rule is a PREFIX, not the enumerated pair: any future main_* classification is caught, and a
  // LAN-only fault stays local (names it as a local case).
  assert.equal(isLocalUnhealthyCause('main_eof'), true);
  assert.equal(isLocalUnhealthyCause('main_timeout'), true);
  assert.equal(isLocalUnhealthyCause('lan_reset'), false);
  assert.equal(isLocalUnhealthyCause(null), false);
  assert.equal(state.incident.local, false);
});

test('fix: an all-healthy window with a supervisor still spawns locally (the guard did not over-tighten)', async () => {
  const { runtime } = judgingHarness();
  noteTicks(runtime, DEFAULTS.JUDGE_HEALTHY_TICKS, {});
  assert.equal(runtime.localHealthy(), true);
});

// =============================================================================================
// Busy handling (the runtime MEASURES elu + timer lateness) and the relabel
// =============================================================================================

test('fix: the runtime measures its own elu AND timer lateness onto ctx, and busy only masks a TIMEOUT', async () => {
  const restarts = [];
  let elu = 0;
  let main = { ok: false, failure: 'timeout', code: 'ETIMEDOUT' };
  const clock = makeClock();
  const { wd } = makeWatchdog({
    now: () => clock.now(),
    probeMain: async () => main,
    restartCtmInProcess: (o) => { restarts.push(o); return { accepted: true, restartId: `r-${restarts.length}` }; },
    // The runtime's busy meter is injectable; only its WINDOW reading (2 args) is used, and it returns
    // the test's current elu. This is the seam production replaces with perf_hooks.eventLoopUtilization.
    eventLoopUtilization: (...args) => (args.length === 2 ? { utilization: elu } : { utilization: 0 }),
  });

  // Tick 1 primes the meter (no previous sample, no previous tick): the timeout counts as main_timeout.
  const t1 = await wd._tickForTest();
  assert.equal(t1.kind, 'unhealthy');
  assert.equal(t1.reason, 'main_timeout');

  // Tick 2 is the same timeout but the loop was BUSY (elu 0.95 ≥ BUSY_ELU) → inconclusive/busy.
  elu = 0.95;
  clock.advance(STEP_MS);
  const t2 = await wd._tickForTest();
  assert.equal(t2.kind, 'inconclusive');
  assert.equal(t2.reason, 'busy');
  assert.equal(t2.cause, null);

  // Tick 3: the loop is idle (elu 0) but this tick's own timer fired 5 s late → the OTHER arm.
  elu = 0;
  clock.advance(STEP_MS + 5_000);
  const t3 = await wd._tickForTest();
  assert.equal(t3.kind, 'inconclusive');
  assert.equal(t3.reason, 'busy');

  // Tick 4: a DECISIVE-looking fast failure (a local errno) is timing-independent — must never mask
  // it, even with the loop busy. This is the boundary of "which causes the busy exclusion applies to".
  main = { ok: false, failure: 'local_errno', code: 'EMFILE' };
  elu = 0.95;
  clock.advance(STEP_MS);
  const t4 = await wd._tickForTest();
  assert.equal(t4.kind, 'unhealthy');
  assert.equal(t4.cause, 'fd_exhausted');

  assert.equal(restarts.length, 0, 'a busy loop never restarts anything, and two faults never reach a verdict');
});

test('fix: a restart whose cause recurs 1 h later is relabelled recurred and opens ONE incident', async () => {
  const dataDir = makeScratch();
  const evidence = fakeFdEvidence('evidence-recur-fixed', { fd: { pct: 0.97 }, recentErrors: [{ at: T0, code: 'EMFILE' }] });

  // Process 1: a decisive fd_exhausted verdict restarts once and leaves a pending judgement on disk.
  const first = makeWatchdog({ dataDir, fdEvidence: evidence });
  await runTicks(first.wd, first.clock, UNHEALTHY_STREAK);
  assert.equal(first.restarts.length, 1, 'the first fault restarts once');

  // Process 2: the next boot judges that restart `fixed` (10 healthy ticks), then the SAME cause faults
  // again an hour later and restarts again — the relabel must fire on that second restart's own tick.
  let main = { ok: true, failure: null, code: null, status: 200 };
  const incidents = [];
  const second = makeWatchdog({
    dataDir,
    now: () => first.clock.now(),
    probeMain: async () => main,
    fdEvidence: evidence,
  });
  second.wd.setIncidentSink((incident) => { incidents.push(incident); }, { machineId: 'box-a' });

  for (let i = 0; i < DEFAULTS.JUDGE_HEALTHY_TICKS; i += 1) {
    if (i > 0) first.clock.advance(STEP_MS);
    await second.wd._tickForTest();
  }
  let snap = second.wd.snapshot();
  assert.equal(snap.pendingJudgement, null, 'the first restart was judged');
  assert.equal(snap.outcomes.byCause.fd_exhausted.fixed, 1, 'judged fixed after 10 healthy ticks');
  assert.equal(incidents.length, 0, 'a fixed restart opens no incident');

  // One hour on, the cause faults again: six unhealthy ticks → a second verdict → a second restart
  // (the budget still allows it). The relabel must happen even though the restart clears state.verdict.
  first.clock.advance(3600_000);
  main = { ok: false, failure: 'local_errno', code: 'EMFILE' };
  for (let i = 0; i < UNHEALTHY_STREAK; i += 1) {
    first.clock.advance(STEP_MS);
    await second.wd._tickForTest();
  }
  snap = second.wd.snapshot();

  assert.equal(second.restarts.length, 1, 'the recurrence restarts the machine again');
  assert.equal(snap.outcomes.byCause.fd_exhausted.fixed || 0, 0, 'the fixed row is no longer fixed');
  assert.equal(snap.outcomes.byCause.fd_exhausted.recurred, 1, 'relabelled recurred');
  assert.equal(incidents.length, 1, 'a recurred outcome opens exactly ONE incident');
  assert.equal(incidents[0].key, 'box-a:fd_exhausted', 'the incident key is `${machineId}:${cause}`');
  assert.equal(incidents[0].trigger, 'recurred', 'the trigger names the recurrence');
});

// =============================================================================================
// The same-tick relabel must be DURABLE *before* the restart is requested.
// =============================================================================================

test('the recurred relabel and its incident are already on disk WHEN the restart is requested', async () => {
  const dataDir = makeScratch();
  const stateFile = path.join(dataDir, 'self-restart', 'state.json');
  const evidence = fakeFdEvidence('evidence-fr3', { fd: { pct: 0.97 }, recentErrors: [{ at: T0, code: 'EMFILE' }] });

  // Process 1: a decisive fd_exhausted verdict restarts once and leaves a pending judgement on disk.
  const first = makeWatchdog({ dataDir, fdEvidence: evidence });
  await runTicks(first.wd, first.clock, UNHEALTHY_STREAK);
  assert.equal(first.restarts.length, 1, 'process 1 restarts once');

  // Process 2: judges that restart `fixed` (10 healthy ticks), then the SAME cause faults again an hour
  // later. The restart fake reads state.json from INSIDE restartCtmInProcess — i.e. the instant the
  // restart is requested and before the graceful drain — so it proves the relabel + incident were made
  // durable BEFORE the request, not raced in the post-loop awaits.
  const onDiskAtCall = [];
  let main = { ok: true, failure: null, code: null, status: 200 };
  const second = makeWatchdog({
    dataDir,
    now: () => first.clock.now(),
    probeMain: async () => main,
    fdEvidence: evidence,
    restartCtmInProcess: () => {
      onDiskAtCall.push(JSON.parse(fs.readFileSync(stateFile, 'utf8')));
      return { accepted: true, restartId: 'r-recur' };
    },
  });
  const incidents = [];
  second.wd.setIncidentSink((incident) => { incidents.push(incident); }, { machineId: 'box-a' });

  for (let i = 0; i < DEFAULTS.JUDGE_HEALTHY_TICKS; i += 1) {
    if (i > 0) first.clock.advance(STEP_MS);
    await second.wd._tickForTest();
  }
  assert.equal(second.wd.snapshot().outcomes.byCause.fd_exhausted.fixed, 1, 'the first restart was judged fixed');
  assert.equal(onDiskAtCall.length, 0, 'no restart has been requested yet');

  // One hour on, the cause faults again: six unhealthy ticks → a second verdict → a second restart.
  first.clock.advance(3600_000);
  main = { ok: false, failure: 'local_errno', code: 'EMFILE' };
  for (let i = 0; i < UNHEALTHY_STREAK; i += 1) {
    first.clock.advance(STEP_MS);
    await second.wd._tickForTest();
  }

  assert.equal(onDiskAtCall.length, 1, 'the recurrence requested exactly one restart');
  const snapshotAtCall = onDiskAtCall[0];
  const rows = (snapshotAtCall.outcomes || []).filter((r) => r && r.kind === 'restart' && r.cause === 'fd_exhausted');
  assert.equal(rows.filter((r) => r.outcome === 'recurred').length, 1,
    'AT CALL TIME: the prior fixed row already reads recurred on disk');
  assert.equal(rows.filter((r) => r.outcome === 'fixed').length, 0, 'AT CALL TIME: no row is still fixed');
  assert.ok(snapshotAtCall.incident, 'AT CALL TIME: the recurred incident is already open on disk');
  assert.equal(snapshotAtCall.incident.key, 'box-a:fd_exhausted', 'the incident key is `${machineId}:${cause}`');
  assert.equal(snapshotAtCall.incident.trigger, 'recurred', 'the trigger names the recurrence');

  // And the incident sink fired before the restart too (the emit happens inside openIncident, which the
  // pre-request relabel awaited).
  assert.equal(incidents.length, 1, 'the incident reached the sink before the restart was requested');
});

// =============================================================================================
// The tick must not walk the guard snapshot every tick
//
// The diagnostic sink reports, on EVERY tick, a main-sync-io-budget-exceeded event for the
// self-restart-probe readFileSync. Those sync reads are NOT per-fd (fd-evidence's count() is one
// statSync on Linux). They are
// deps.guardSnapshot() walking every HOSTED session — two synchronous /proc/<pid>/cgroup reads each
// (lib/restart-survival.js:78-79) — and the ctx literal called it unconditionally, on every tick
// (runTick → `guardBlockingCount: guardBlockingCount()`). The policy reads ctx.guardBlockingCount in
// exactly ONE place, lib/self-restart-policy.js:506, reached only on an UNHEALTHY tick that already
// cleared every earlier gate, so a healthy tick never needs it. The fix is a memoised getter
// (defineLazyGuardCount): the snapshot runs at most once per tick, and never on the ticks that do not
// ask. These rows pin that property with a spy, not a timer.
// =============================================================================================

test('a healthy tick never consults the guard snapshot (the session walk is O(0) per tick)', async () => {
  let calls = 0;
  const { wd, clock } = makeWatchdog({
    probeMain: async () => ({ ok: true, failure: null, code: null, status: 200 }),
    probeLan: async () => [],
    guardSnapshot: () => { calls += 1; return { blockingCount: 5, blockers: [] }; },
  });
  for (let i = 0; i < 20; i += 1) {
    if (i > 0) clock.advance(STEP_MS);
    const tick = await wd._tickForTest();
    assert.equal(tick.kind, 'healthy', `tick ${i + 1} is healthy`);
  }
  // Non-zero blockingCount is irrelevant: the policy never reads ctx.guardBlockingCount on a tick with
  // no verdict, so the session-walking snapshot must not run at all. Before the fix this is 20.
  assert.equal(calls, 0, 'a healthy tick must not walk the guard snapshot');
});

test('a fault tick consults the guard snapshot at most once per tick (memoised)', async () => {
  let calls = 0;
  const perTick = [];
  const { wd, clock } = makeWatchdog({
    guardSnapshot: () => { calls += 1; return { blockingCount: 2, blockers: [] }; },
  });
  for (let i = 0; i < UNHEALTHY_STREAK + 2; i += 1) {
    if (i > 0) clock.advance(STEP_MS);
    const before = calls;
    await wd._tickForTest();
    perTick.push(calls - before);
  }
  // The verdict opens on the UNHEALTHY_STREAK-th tick, and holds from then on. Every step() call in
  // one tick shares the tick's ctx, so the memoised getter resolves the snapshot once — never once per
  // step. The count IS read (the hold depends on it), so this is memoisation, not suppression.
  assert.ok(calls > 0, 'the guard snapshot is consulted once a verdict is held');
  assert.ok(perTick.every((n) => n <= 1), `at most one snapshot per tick, got ${JSON.stringify(perTick)}`);
  assert.equal(wd.snapshot().lastTick.action, 'hold');
  assert.equal(wd.snapshot().state, 'holding');
});

// =============================================================================================
// The LAN probe must only dial THIS process's own CURRENT addresses
//
// deps.lanListeners() returns the rows the LAN listener bound, frozen at bind time. If the machine's
// address changes (DHCP renew, a laptop off-LAN), the row keeps a STALE ip; dialling it fails and the
// classifier reads that as a LAN fault — a false restart path. probeLanDefault now keeps only rows
// whose ip is CURRENTLY assigned to a local interface (deps.networkInterfaces, default the OS), and a
// row whose ip is gone is recorded `{ok: null, skipped: true}` — which lib/self-restart-policy.js:213
// DROPS, so a tick whose rows are all gone carries no LAN reading (never unhealthy for LAN).
// RFC 5737 test addresses only; the dial is a spy, so nothing binds a port.
// =============================================================================================

/** A per-row dial spy: records the ips it was handed and answers a healthy identity GET. */
function makeDialSpy(dialled) {
  return (row) => {
    dialled.push({ ip: row.ip, port: row.port });
    return Promise.resolve({ ip: row.ip, port: row.port, ok: true, failure: null, code: null, status: 200 });
  };
}

test('a LAN row whose ip is no longer local is never dialled, and is not unhealthy', async () => {
  const dialled = [];
  const { wd, clock } = makeWatchdog({
    probeMain: async () => ({ ok: true, failure: null, code: null, status: 200 }),
    probeLan: null, // the PRODUCTION default probe
    probeLanRow: makeDialSpy(dialled),
    // The machine moved off-LAN: the address the row bound (198.51.100.10) is on no interface now.
    networkInterfaces: () => ({ lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }),
    lanListeners: () => [{ ip: '198.51.100.10', port: 3466, spki: 'x' }],
  });
  const snap = await runTicks(wd, clock, 3);
  assert.deepEqual(dialled, [], 'a gone address is never dialled');
  assert.equal(snap.lastTick.kind, 'healthy', 'all-gone LAN rows are "no LAN reading", not unhealthy');
  assert.equal(snap.lastTick.cause, null, 'no LAN cause is raised for a skipped row');
  assert.equal(snap.streak.count, 0, 'a skipped LAN row adds no streak');
});

test('a LAN row whose ip IS currently local is dialled', async () => {
  const dialled = [];
  const { wd, clock } = makeWatchdog({
    probeMain: async () => ({ ok: true, failure: null, code: null, status: 200 }),
    probeLan: null,
    probeLanRow: makeDialSpy(dialled),
    networkInterfaces: () => ({ eth9: [{ family: 'IPv4', address: '203.0.113.7', internal: false }] }),
    lanListeners: () => [{ ip: '203.0.113.7', port: 3466, spki: 'x' }],
  });
  const snap = await runTicks(wd, clock, 1);
  assert.deepEqual(dialled, [{ ip: '203.0.113.7', port: 3466 }], 'a present address is dialled once');
  assert.equal(snap.lastTick.kind, 'healthy');
});

test('a row from a hypothetical POOL MEMBER address is never dialled', async () => {
  const dialled = [];
  const { wd, clock } = makeWatchdog({
    probeMain: async () => ({ ok: true, failure: null, code: null, status: 200 }),
    probeLan: null,
    probeLanRow: makeDialSpy(dialled),
    // The pool member's address (RFC 5737) is not on any local interface.
    networkInterfaces: () => ({ lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }] }),
    lanListeners: () => [{ ip: '192.0.2.10', port: 3466, spki: 'x' }],
  });
  const snap = await runTicks(wd, clock, 3);
  assert.deepEqual(dialled, [], "a pool member's address is never dialled");
  assert.equal(snap.lastTick.kind, 'healthy');
});

test('the local-address filter keeps this machine\'s own rows and drops only the gone ones', async () => {
  const dialled = [];
  const { wd, clock } = makeWatchdog({
    probeMain: async () => ({ ok: true, failure: null, code: null, status: 200 }),
    probeLan: null,
    probeLanRow: makeDialSpy(dialled),
    // One present row, one gone row, one loopback row (internal entries ARE local).
    networkInterfaces: () => ({
      lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
      eth9: [{ family: 'IPv4', address: '203.0.113.7', internal: false }],
    }),
    lanListeners: () => [
      { ip: '203.0.113.7', port: 1, spki: 'a' },
      { ip: '192.0.2.10', port: 2, spki: 'b' },
      { ip: '127.0.0.1', port: 3, spki: 'c' },
    ],
  });
  await runTicks(wd, clock, 1);
  assert.deepEqual(dialled.map((r) => r.ip).sort(), ['127.0.0.1', '203.0.113.7'],
    'exactly the present (and loopback) rows are dialled; the gone one is not');
});

// The snapshot carries lastFalseRestart; the PURE trust-level cases live in tests/self-restart-trust.test.js.

test('the watchdog snapshot exposes lastFalseRestart for a real (unneeded) restart', async () => {
  const dataDir = makeScratch();
  const evidence = fakeFdEvidence('evidence-fake-lfr', { fd: { pct: 0.3 }, recentErrors: [] });
  const first = makeWatchdog({ dataDir, fdEvidence: evidence });
  await runTicks(first.wd, first.clock, UNHEALTHY_STREAK);

  const second = makeWatchdog({ dataDir, ...HEALTHY_PROBES, now: () => first.clock.now() });
  await second.wd._tickForTest();
  const snap = second.wd.snapshot();
  assert.equal(snap.outcomes.byCause.fd_exhausted.unneeded, 1);
  assert.equal(snap.falseAlarmUntil, first.clock.now() + 24 * 3600_000, 'the alarm is raised');
  assert.ok(snap.lastFalseRestart, 'the row behind the alarm rides the snapshot');
  assert.equal(snap.lastFalseRestart.cause, 'fd_exhausted');
  assert.equal(snap.lastFalseRestart.outcome, 'unneeded');
  assert.equal(snap.lastFalseRestart.at, snap.falseAlarmUntil - 24 * 3600_000, 'at is exactly 24 h before the alarm');
});
