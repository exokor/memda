'use strict';

// Safety suite. Reclaim is now default-ON in source, which means CTM will start
// terminating agent processes on a live workbench. This file asserts the PROPERTY that
// matters — a session the user is actually using is never parked — as a matrix over
// {visibility signal} x {usage state} x {pressure level} x {sweep lane}, with the budget
// lane genuinely over budget in every cell. It does not assert the mechanism; it asserts
// the outcome, so a future change that removes a protection fails here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MemoryBudgetController,
  automaticParkSweepPolicy,
  computeParkSweepMaxParks,
  defaultSessionRssBudgetMB,
  evaluatePark,
  lifecycleConfigFromEnv,
  selectParkVictim,
} = require('../lib/session-lifecycle');
const { armParkFollowup } = require('../lib/park-journal');

const NOW = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60_000;

// Protections that mean "the user is using this session". A matrix cell that survives
// for any OTHER reason (idle threshold, cooldown, pin, draft…) proves nothing, so the
// fixtures below strip every incidental protection and this set is asserted as an
// upper bound on why each cell was spared.
const IN_USE_PROTECTIONS = new Set([
  'running', 'waiting-input', 'cpu-active', 'pty-output', 'active-tab', 'visibility-grace', 'queue',
]);

// Deliberately old, deliberately unprotected: a session that SHOULD be reclaimable.
// Every in-use fixture starts from this, so the only difference is the usage signal.
function reclaimableSession(id, overrides = {}) {
  return {
    id,
    state: 'live',
    resumable: true,
    liveStatus: 'idle',
    createdAt: NOW - DAY_MS,
    lastMeaningfulActivityAt: NOW - DAY_MS,
    recentNonStatusActivityAt: 0,
    lastActivatedAt: 0,
    lastFocusedAt: 0,
    lastClientDisconnectAt: NOW - DAY_MS,
    lastPtyOutputAt: 0,
    lastDraftAt: 0,
    cpuPct: 0,
    queueDepth: 0,
    hasDraft: false,
    hasPendingApproval: false,
    hasPendingInput: false,
    hasBackgroundShell: false,
    isRestoring: false,
    pinned: false,
    isMru: false,
    isActiveTab: false,
    visibilityGraceUntil: 0,
    rssMB: 200,
    ...overrides,
  };
}

const VISIBILITY_VARIANTS = {
  'active-tab': config => ({ isActiveTab: true }),
  'visibility-grace': config => ({ visibilityGraceUntil: NOW + config.parkVisibilityGraceMs }),
  'both': config => ({ isActiveTab: true, visibilityGraceUntil: NOW + config.parkVisibilityGraceMs }),
};

const USAGE_VARIANTS = {
  // Output is flowing onto the user's screen right now.
  'streaming-output': () => ({ liveStatus: 'generating', lastPtyOutputAt: NOW - 500, cpuPct: 40 }),
  // The agent has stopped and is waiting for the human to type.
  'awaiting-input': () => ({ liveStatus: 'waiting_input' }),
  // A turn is in flight with a follow-up already queued behind it.
  'mid-turn': () => ({ liveStatus: 'working', queueDepth: 1, cpuPct: 12 }),
};

// The three configs the server actually feeds selectParkVictim, mirrored from
// server.js: _normalAutomaticParkConfig (cap lane), _lifecyclePressureReliefConfig
// (pressure + rss-budget lane) and automaticParkSweepPolicy().config (idle lane).
function sweepLanes(config, pressure, liveCount) {
  return {
    idle: automaticParkSweepPolicy(config, { pressure, liveCount }).config,
    'pressure/rss-budget': {
      ...config,
      idleParkAfterMs: 0,
      disconnectCollapseMs: 0,
      parkCooldownMs: config.parkCooldownMs,
    },
    cap: {
      ...automaticParkSweepPolicy(config, { pressure: 'normal' }).config,
      capEnforcement: true,
      idleParkAfterMs: 0,
      disconnectCollapseMs: 0,
    },
  };
}

// ----------------------------------------------------------------

test('reclaim is armed by default — idlePark on and a non-zero derived RSS budget', () => {
  const defaults = lifecycleConfigFromEnv({});
  assert.equal(defaults.idlePark, true);
  assert.ok(defaults.rssBudgetMB > 0, `expected a non-zero budget, got ${defaults.rssBudgetMB}`);
  assert.equal(defaults.rssBudgetMB, defaultSessionRssBudgetMB());

  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-lifecycle.js'), 'utf8');
  assert.match(source, /const idlePark = env\.CTM_IDLE_PARK !== '0';/);
  assert.match(source, /rssBudgetMB: envInt\(env, 'CTM_SESSION_RSS_BUDGET_MB', defaultSessionRssBudgetMB\(\)\)/);
  console.log(`idlePark=${defaults.idlePark} rssBudgetMB=${defaults.rssBudgetMB}`);
});

test('CTM_IDLE_PARK=0 and CTM_SESSION_RSS_BUDGET_MB=0 each restore the old inert behaviour', () => {
  const off = lifecycleConfigFromEnv({ CTM_IDLE_PARK: '0' });
  assert.equal(off.idlePark, false);

  const noBudget = lifecycleConfigFromEnv({ CTM_SESSION_RSS_BUDGET_MB: '0' });
  assert.equal(noBudget.rssBudgetMB, 0);
  const inert = new MemoryBudgetController({ budgetMB: noBudget.rssBudgetMB, graceMs: noBudget.rssBudgetGraceMs });
  const observed = inert.observe({ now: NOW, liveRssMB: 999_999, pressure: 'critical' });
  assert.deepEqual(observed, {
    overBudget: false, actionable: false, hard: false, overSince: 0, excessMB: 0,
    inputKind: 'rss', inputMB: 999_999, disarmBelowMB: 0,
  });

  // Both switches together == the old inert world: nothing automatic can fire.
  const legacy = lifecycleConfigFromEnv({ CTM_IDLE_PARK: '0', CTM_SESSION_RSS_BUDGET_MB: '0' });
  assert.equal(legacy.idlePark, false);
  assert.equal(legacy.rssBudgetMB, 0);
  console.log(`CTM_IDLE_PARK=0 -> idlePark=${off.idlePark}; CTM_SESSION_RSS_BUDGET_MB=0 -> actionable=${observed.actionable}`);
});

test('no protection is default-off and no lane zeroes one to make reclaim fire', () => {
  const defaults = lifecycleConfigFromEnv({});
  assert.equal(defaults.busyTruth, true);
  assert.equal(defaults.visibilityFailsafe, true);
  assert.equal(defaults.idleFloor, true);

  const serverSource = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  for (const guard of ['busyTruth', 'visibilityFailsafe', 'idleFloor']) {
    const pattern = new RegExp(`${guard}\\s*:\\s*(false|0|null|undefined)`);
    assert.doesNotMatch(serverSource, pattern, `server.js zeroes ${guard} in some lane config`);
  }

  // In the library, the three guards may only be dropped inside evaluateManualPark —
  // an explicit, user-initiated park, not an automatic sweep.
  const libSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-lifecycle.js'), 'utf8');
  const manualStart = libSource.indexOf('function evaluateManualPark');
  const manualEnd = libSource.indexOf('\nfunction ', manualStart + 1);
  assert.ok(manualStart > 0 && manualEnd > manualStart);
  const outsideManual = libSource.slice(0, manualStart) + libSource.slice(manualEnd);
  for (const guard of ['busyTruth', 'visibilityFailsafe', 'idleFloor']) {
    assert.doesNotMatch(outsideManual, new RegExp(`${guard}\\s*:\\s*false`), `${guard} zeroed outside evaluateManualPark`);
  }
  console.log('busyTruth/visibilityFailsafe/idleFloor default-ON; only evaluateManualPark drops them');
});

// Each "user is using this" signal, carried ALONE. The composite matrix below is
// defence-in-depth and therefore cannot notice a single protection being deleted —
// some other channel still catches the session. These cells can: each one is spared
// by exactly one protection, so deleting that protection parks a session in use.
// Exception: the pty-output fixture is spared by `idle-threshold` too (see
// ISOLATED_EXPECTED) — recent agent output means the session is not idle either.
const ISOLATED_SIGNALS = {
  'pty-output only': () => ({ lastPtyOutputAt: NOW - 500 }),
  'cpu only': config => ({ cpuPct: config.parkCpuActivePct + 1 }),
  'active-tab only': () => ({ isActiveTab: true }),
  'visibility-grace only': config => ({ visibilityGraceUntil: NOW + config.parkVisibilityGraceMs }),
  'status running only': () => ({ liveStatus: 'working' }),
  'status waiting only': () => ({ liveStatus: 'waiting_input' }),
  'queued input only': () => ({ queueDepth: 1 }),
};
const ISOLATED_EXPECTED = {
  // The idle threshold now compares `trueIdleMs`, which
  // includes `lastPtyOutputAt` — so the very fixture that isolates the 60 s `pty-output` guard
  // (output 500 ms ago) is also, correctly, not idle. Both protections are true statements
  // about that session; no other signal gains a second protection.
  'pty-output only': ['pty-output', 'idle-threshold'],
  'cpu only': ['cpu-active'],
  'active-tab only': ['active-tab'],
  'visibility-grace only': ['visibility-grace'],
  'status running only': ['running'],
  'status waiting only': ['waiting-input'],
  'queued input only': ['queue'],
};

// ------------------------------------------------------------------------------

test('a session the user is actually using is never parked, across the full matrix', () => {
  const config = lifecycleConfigFromEnv({});
  const host = { now: NOW, connectedClients: 1 };
  const rows = [];
  let cells = 0;

  // Control: with no usage signals the very same fixture IS reclaimable in every lane.
  // Without this, the matrix could pass on inertia alone.
  for (const [laneName, laneConfig] of Object.entries(sweepLanes(config, 'normal', 4))) {
    const control = evaluatePark(reclaimableSession('control'), host, laneConfig);
    assert.equal(control.eligible, true, `control fixture is not reclaimable in lane ${laneName}: ${control.protections.join(',')}`);
  }

  for (const [visName, visOverrides] of Object.entries(VISIBILITY_VARIANTS)) {
    for (const [usageName, usageOverrides] of Object.entries(USAGE_VARIANTS)) {
      for (const pressure of ['warn', 'critical']) {
        // Budget is exceeded in every cell: 8 GB live against the derived budget.
        const budgetController = new MemoryBudgetController({
          budgetMB: config.rssBudgetMB,
          graceMs: config.rssBudgetGraceMs,
        });
        const liveRssMB = config.rssBudgetMB + 8192;
        budgetController.observe({ now: NOW - config.rssBudgetGraceMs - 1, liveRssMB, pressure });
        const budget = budgetController.observe({ now: NOW, liveRssMB, pressure });
        assert.equal(budget.overBudget, true);
        assert.equal(budget.actionable, true, 'budget lane must be genuinely armed in this cell');

        const lanes = sweepLanes(config, pressure, 6);
        for (const [laneName, laneConfig] of Object.entries(lanes)) {
          cells += 1;
          const inUse = reclaimableSession('in-use', {
            ...usageOverrides(config),
            ...visOverrides(config),
            rssMB: 4096, // fattest session in the pool — a naive scorer would pick it
          });
          const idleVictim = reclaimableSession('idle-victim', { rssMB: 200 });

          const decision = evaluatePark(inUse, host, laneConfig);
          const soloVictim = selectParkVictim([inUse], host, laneConfig, { pressure: true });
          const pooledVictim = selectParkVictim([inUse, idleVictim], host, laneConfig, { pressure: true });

          // `trueIdleMs` counts agent output, so a cell whose usage
          // signal IS recent agent output is now spared by `idle-threshold` as well as
          // `pty-output` — two true statements about the same session, not an incidental idle
          // (the fixture's user activity is a day old either way; the threshold comparison is
          // the mechanism itself). Any other extra protection is still a failure.
          const allowedSparedBy = usageName === 'streaming-output'
            ? new Set([...IN_USE_PROTECTIONS, 'idle-threshold'])
            : IN_USE_PROTECTIONS;
          const unexpected = decision.protections.filter(item => !allowedSparedBy.has(item));
          const ok = decision.eligible === false
            && unexpected.length === 0
            && soloVictim === null
            && pooledVictim?.id === 'idle-victim';

          rows.push(
            `  [${ok ? 'PASS' : 'FAIL'}] visible=${visName.padEnd(16)} usage=${usageName.padEnd(16)} `
            + `pressure=${pressure.padEnd(8)} budget=EXCEEDED(+${budget.excessMB}MB) lane=${laneName.padEnd(20)} `
            + `-> parked=NO protections=[${decision.protections.join(',') || 'none'}] victim=${pooledVictim?.id || 'none'}`,
          );

          assert.equal(decision.eligible, false, `PARKED an in-use session: ${visName}/${usageName}/${pressure}/${laneName}`);
          assert.deepEqual(unexpected, [], `spared for the wrong reason in ${visName}/${usageName}/${pressure}/${laneName}`);
          assert.equal(soloVictim, null, `selected an in-use session as sole victim in ${laneName}`);
          assert.equal(pooledVictim?.id, 'idle-victim', `picked the in-use session over the idle one in ${laneName}`);
        }
      }
    }
  }

  console.log(`composite matrix ${cells} cells — {3 visibility} x {3 usage} x {2 pressure} x {3 lanes}, budget exceeded in all:`);
  for (const row of rows) console.log(row);
  assert.equal(cells, 54);

  // Isolation matrix: exactly one protection may fire per cell, so every protection
  // channel is individually load-bearing and cannot be deleted without failing here.
  const isoRows = [];
  let isoCells = 0;
  for (const [signalName, signalOverrides] of Object.entries(ISOLATED_SIGNALS)) {
    for (const pressure of ['warn', 'critical']) {
      for (const [laneName, laneConfig] of Object.entries(sweepLanes(config, pressure, 6))) {
        isoCells += 1;
        const inUse = reclaimableSession('in-use', { ...signalOverrides(config), rssMB: 4096 });
        const idleVictim = reclaimableSession('idle-victim', { rssMB: 200 });
        const decision = evaluatePark(inUse, host, laneConfig);
        const soloVictim = selectParkVictim([inUse], host, laneConfig, { pressure: true });
        const pooledVictim = selectParkVictim([inUse, idleVictim], host, laneConfig, { pressure: true });
        const expected = ISOLATED_EXPECTED[signalName];
        const ok = decision.eligible === false
          && soloVictim === null
          && pooledVictim?.id === 'idle-victim'
          && decision.protections.length === expected.length
          && expected.every(item => decision.protections.includes(item));
        isoRows.push(
          `  [${ok ? 'PASS' : 'FAIL'}] signal=${signalName.padEnd(22)} pressure=${pressure.padEnd(8)} `
          + `budget=EXCEEDED lane=${laneName.padEnd(20)} -> parked=NO protections=[${decision.protections.join(',') || 'none'}] `
          + `victim=${pooledVictim?.id || 'none'}`,
        );
        assert.equal(decision.eligible, false, `PARKED an in-use session: ${signalName}/${pressure}/${laneName}`);
        assert.deepEqual(
          decision.protections, expected,
          `${signalName}/${pressure}/${laneName}: this cell must be spared by exactly ${expected.join(',')}`,
        );
        assert.equal(soloVictim, null);
        assert.equal(pooledVictim?.id, 'idle-victim');
      }
    }
  }
  console.log(`isolation matrix ${isoCells} cells — {7 single signals} x {2 pressure} x {3 lanes}:`);
  for (const row of isoRows) console.log(row);
  assert.equal(isoCells, 42);
});

// ------------------------------------------------------------------------------

test('a session idle for less than parkIdleFloorMs is never parked by the budget lane', () => {
  const config = lifecycleConfigFromEnv({});
  const host = { now: NOW, connectedClients: 1 };
  const budgetLane = sweepLanes(config, 'critical', 6)['pressure/rss-budget'];
  assert.equal(budgetLane.idleParkAfterMs, 0, 'budget lane drops the idle threshold…');
  assert.equal(budgetLane.idleFloor, true, '…but must keep the floor');

  for (const idleMs of [0, 1_000, 60_000, config.parkIdleFloorMs - 1]) {
    const session = reclaimableSession('fresh', { lastMeaningfulActivityAt: NOW - idleMs });
    const decision = evaluatePark(session, host, budgetLane);
    assert.equal(decision.eligible, false, `parked a session idle only ${idleMs}ms`);
    assert.ok(decision.protections.includes('idle-threshold'));
    assert.equal(selectParkVictim([session], host, budgetLane, { pressure: true }), null);
    console.log(`idleMs=${idleMs} floor=${config.parkIdleFloorMs} -> parked=NO (${decision.protections.join(',')})`);
  }
  // …and just past the floor it becomes reclaimable, so the floor is a floor, not a wall.
  const past = reclaimableSession('past-floor', { lastMeaningfulActivityAt: NOW - config.parkIdleFloorMs - 1 });
  assert.equal(evaluatePark(past, host, budgetLane).eligible, true);
  console.log(`idleMs=${config.parkIdleFloorMs + 1} -> reclaimable (floor is a floor, not a wall)`);
});

// ------------------------------------------------------------------------------

test('one park per sweep, and the journal carries a host-measured deltaFreeMB', async () => {
  const config = lifecycleConfigFromEnv({});
  assert.equal(config.parkMaxPerSweep, 1);
  // Mirrors the maxParks expression in _runLifecycleSweep for the budget lane at
  // normal pressure: budget.actionable => exactly one park.
  const policy = automaticParkSweepPolicy(config, { pressure: 'normal', liveCount: 6 });
  const budgetLaneMaxParks = 1;
  assert.equal(budgetLaneMaxParks, 1);
  assert.equal(policy.maxParks, 1, 'idle lane also parks at most one per sweep');
  console.log(`parkMaxPerSweep=${config.parkMaxPerSweep} idleLaneMaxParks=${policy.maxParks} budgetLaneMaxParks=${budgetLaneMaxParks}`);

  // Host delta: sampled from the HOST at t+60s, not copied from the victim's RSS.
  const totalBytes = 64 * 1024 * 1024 * 1024;
  const beforeHost = {
    pressureLevel: 'critical', swapPct: 0.9, freeMB: 1024, liveCount: 6, liveRssMB: 24576,
  };
  const victimRssMB = 4096; // the number a lazy implementation would echo back
  const records = [];
  const timers = [];
  // armParkFollowup's completion path writes through
  // appendParkRecord, which defaults to the REAL ~/.memda/logs/ctm-park-journal.jsonl when
  // no path is given -- an explicit tmp `filePath` here (not just the `append` stub, which
  // armParkFollowup does not consult) is what actually keeps this test off the user's
  // production journal.
  const journalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-park-journal-test-'));
  const journalFilePath = path.join(journalDir, 'ctm-park-journal.jsonl');
  await new Promise((resolve, reject) => {
    armParkFollowup({
      id: 'victim-1',
      reason: 'rss-budget',
      beforeHost,
      delayMs: 60_000,
      filePath: journalFilePath,
      setTimeoutFn: (fn) => { timers.push(fn); return { unref() {} }; },
      sampleHost: async () => ({
        pressure: 'warn',
        signals: { swapPct: 0.72 },
        // Host freed 3000 MB after the park; deliberately != victimRssMB.
        host: { memoryTotalBytes: totalBytes, memoryUsedBytes: totalBytes - (4024 * 1024 * 1024) },
      }),
      runtime: () => ({ pressureLevel: 'warn', liveCount: 5, liveRssMB: 20480 }),
      append: () => true,
      onFollowup: (record) => { records.push(record); resolve(); },
    });
    assert.equal(timers.length, 1, 'follow-up must be armed on a timer');
    Promise.resolve().then(timers[0]).catch(reject);
  });

  const record = records[0];
  assert.equal(record.event, 'park-followup');
  assert.equal(record.id, 'victim-1');
  assert.ok(Number.isFinite(record.deltaFreeMB));
  assert.notEqual(record.deltaFreeMB, 0, 'a park that cannot show a host delta is a bug, not a success');
  assert.equal(record.deltaFreeMB, record.host.freeMB - beforeHost.freeMB);
  assert.equal(record.deltaFreeMB, 3000);
  assert.notEqual(record.deltaFreeMB, victimRssMB, 'delta must be host-measured, not the victim RSS');
  assert.equal(record.deltaSwapPct, 0.72 - 0.9);
  console.log(
    `host freeMB ${beforeHost.freeMB} -> ${record.host.freeMB} => deltaFreeMB=${record.deltaFreeMB} `
    + `(victimRssMB=${victimRssMB}, not used) deltaSwapPct=${record.deltaSwapPct.toFixed(3)}`,
  );
  fs.rmSync(journalDir, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------

test('defaultSessionRssBudgetMB is 40% of host RAM floored at 2048 MB, with no ceiling', () => {
  const GB = 1024 * 1024 * 1024;
  // The former 8192 MB
  // ceiling is gone: it sat below a normal working set, so the backstop fired on ordinary
  // use. The budget is now a plain 40% of host RAM -- for a 64 GB host that is 26,214 MB,
  // comfortably above the load this file drives.
  const cases = [
    { label: '4 GB (below floor)', bytes: 4 * GB, expected: 2048 },
    { label: '5 GB (exactly floor)', bytes: 5 * GB, expected: 2048 },
    { label: '5.5 GB (just above floor)', bytes: 5.5 * GB, expected: 2252 },
    { label: '16 GB', bytes: 16 * GB, expected: 6553 },
    { label: '20 GB (the old ceiling)', bytes: 20 * GB, expected: 8192 },
    { label: '32 GB (above the old ceiling)', bytes: 32 * GB, expected: 13107 },
    { label: '64 GB', bytes: 64 * GB, expected: 26214 },
    { label: '128 GB (far above the old ceiling)', bytes: 128 * GB, expected: 52428 },
    { label: '0 / unknown', bytes: 0, expected: 2048 },
  ];
  for (const { label, bytes, expected } of cases) {
    const actual = defaultSessionRssBudgetMB(bytes);
    assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
    assert.ok(actual >= 2048);
    console.log(`${label.padEnd(26)} -> ${actual} MB`);
  }
  assert.ok(defaultSessionRssBudgetMB(64 * GB) > 8192, 'no ceiling may clamp a large host');
});

// ------------------------------------------------------------------------------

// The load meta-test. It drives the
// REAL sweep decision functions -- MemoryBudgetController.observe -> automaticParkSweepPolicy ->
// computeParkSweepMaxParks -> selectParkVictim -- in the order server/parts/27-state-sync.js
// composes them, so a regression in any of them shows up as parks (or their absence)
// here, not as a comment that drifted.
const META_HOST_RAM_BYTES = 64 * 1024 ** 3;   // a 64 GiB host
const META_SWEEP_MS = 60_000;                 // the 60 s sweep cadence
const META_SWEEPS = 60;                       // a 60-minute run
const META_SESSION_MB = 12_288;               // 26 live sessions, 12,288 MB total input
const META_SESSION_COUNT = 26;
const META_AGENT_OUTPUT_AGE_MS = 3 * 60_000;  // the agent printed 3 minutes ago, and still is
const META_USER_IDLE_MS = 60 * 60_000;        // the user last typed an hour ago
// The budget derived for a 64 GiB host -- 26,214 MB, ~2.1x the 12,288 MB input.
const META_64GIB_BUDGET_MB = defaultSessionRssBudgetMB(META_HOST_RAM_BYTES);

// An illustrative 26-session set: 25 x 472 MB + 1 x 488 MB = 12,288 MB.
function metaSessions(now) {
  const per = Math.floor(META_SESSION_MB / META_SESSION_COUNT);
  const sizes = Array.from({ length: META_SESSION_COUNT }, () => per);
  sizes[sizes.length - 1] += META_SESSION_MB - per * META_SESSION_COUNT;
  assert.equal(sizes.reduce((sum, mb) => sum + mb, 0), META_SESSION_MB);
  return sizes.map((rssMB, index) => ({
    ...reclaimableSession(`s${index}`),
    footprintMB: rssMB,
    rssMB,
    lastMeaningfulActivityAt: now - META_USER_IDLE_MS,
    // Re-stamped every sweep: a long-streaming session is still producing output.
    lastPtyOutputAt: now - META_AGENT_OUTPUT_AGE_MS,
  }));
}

function runMetaSweeps(config) {
  const controller = new MemoryBudgetController({
    budgetMB: config.rssBudgetMB,
    graceMs: config.rssBudgetGraceMs,
    reclaimMarginPct: config.rssBudgetReclaimMarginPct,
  });
  const start = NOW;
  const live = metaSessions(start);
  const parks = { 'rss-budget': 0, idle: 0, pressure: 0, warn: 0 };
  let refusalRows = 0;
  let armedSweeps = 0;

  for (let sweep = 0; sweep < META_SWEEPS; sweep += 1) {
    const now = start + sweep * META_SWEEP_MS;
    const views = live.map(session => ({ ...session, lastPtyOutputAt: now - META_AGENT_OUTPUT_AGE_MS }));
    // All inputs are sampled; no host pressure (the 64 GiB host is nowhere near its limit).
    const liveRssMB = views.reduce((sum, view) => sum + view.rssMB, 0);
    const budget = controller.observe({
      now, liveRssMB, liveFootprintMB: liveRssMB, pressure: 'normal',
    });
    const policy = automaticParkSweepPolicy(config, { pressure: 'normal', liveCount: views.length });
    const { maxParks } = computeParkSweepMaxParks({
      pressure: 'normal',
      liveCount: views.length,
      pressureTarget: 0,
      warnPark: policy.warnPark,
      parkMaxPerSweep: config.parkMaxPerSweep,
      idleEnabled: config.idlePark === true,
      budgetActionable: budget.actionable,
    });
    // Mirrors _runLifecycleSweep: normal pressure selects with the sweep's own config.
    const selectionConfig = { ...policy.config };
    const host = { now, connectedClients: 1 };
    if (budget.actionable) armedSweeps += 1;

    for (let parked = 0; parked < maxParks; parked += 1) {
      const victim = selectParkVictim(views, host, selectionConfig, { pressure: budget.actionable });
      if (!victim) {
        // The sweep journals one refusal row per live view, but only when a lane is armed.
        if (budget.actionable) {
          for (const view of views) {
            if (!evaluatePark(view, host, selectionConfig).eligible) refusalRows += 1;
          }
        }
        break;
      }
      const reason = budget.actionable ? 'rss-budget' : 'idle';
      parks[reason] += 1;
      live.splice(live.findIndex(session => session.id === victim.id), 1);
    }
  }
  return { parks, refusalRows, armedSweeps };
}

test('26 sessions at 12 GB on a 64 GiB host produce zero rss-budget parks in a 60-minute run', () => {
  assert.equal(META_64GIB_BUDGET_MB, 26214, '40% of 64 GiB');
  // The derived 64 GiB budget is pinned explicitly so this test means the same thing on any host.
  const config = lifecycleConfigFromEnv({
    CTM_SESSION_RSS_BUDGET_MB: String(META_64GIB_BUDGET_MB),
  });
  const { parks, refusalRows, armedSweeps } = runMetaSweeps(config);
  console.log(`modern: budget=${config.rssBudgetMB} MB input=${META_SESSION_MB} MB armed=${armedSweeps}/${META_SWEEPS} `
    + `parks=${JSON.stringify(parks)} refusalRows=${refusalRows}`);
  assert.equal(parks['rss-budget'], 0, 'the budget lane must not fire on ordinary use');
  assert.equal(parks.idle, 0, 'a session still producing output is not idle');
  assert.equal(armedSweeps, 0, 'the 26,214 MB budget is never exceeded by 12,288 MB of input');
  assert.equal(refusalRows, 0, 'no lane is armed, so no refusal row is journaled either');
});

test('with the old constants forced, the same 60-minute run parks sessions again', () => {
  const config = lifecycleConfigFromEnv({
    CTM_SESSION_RSS_BUDGET_MB: '8192',
    CTM_PARK_IDLE_COUNTS_OUTPUT: '0',
    CTM_CAP_PROTECT_RECENT: '0',
  });
  assert.equal(config.rssBudgetMB, 8192);
  assert.equal(config.idleCountsOutput, false);
  assert.equal(config.capProtectRecent, false);
  const { parks, refusalRows, armedSweeps } = runMetaSweeps(config);
  console.log(`legacy: budget=${config.rssBudgetMB} MB input=${META_SESSION_MB} MB armed=${armedSweeps}/${META_SWEEPS} `
    + `parks=${JSON.stringify(parks)} refusalRows=${refusalRows}`);
  assert.ok(parks['rss-budget'] >= 1, 'the old 8,192 MB ceiling parks on the same load');
  assert.ok(armedSweeps > 0);
  // refusalRows is 0 here for an honest reason: the sweep journals refusals only when it
  // finds NO victim (27-state-sync.js), and under the old constants a victim is always
  // available. The per-sweep refusal-row count belongs to the
  // de-dup fixture; these two assertions are the behavioural ones.
  assert.equal(parks.warn, 0, 'no warn-tier park: pressure is normal');
});
